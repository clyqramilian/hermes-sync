// Memory sync on the client (SPEC §5). Per file (MEMORY.md, USER.md):
//   plan:  read local under Hermes's lock (released at once), fetch the hub's copy, load the base,
//          merge entries (merge.ts), check limits;
//   apply: push to the hub first (If-Match), then re-take the lock, verify the local file is still
//          what was read, snapshot it to history and commit. Hermes's lock is never held across a
//          network call. The base advances only when both sides hold the merged bytes, so an
//          interrupted cycle re-merges next time instead of losing entries.
// Over limit: nothing is written; the exact merged text goes to conflicts/memories/<file>-<ts>.md.
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Settings } from "../config.js";
import type { Ledger } from "../conflicts.js";
import { ABSENT, atomicWrite, sha256, snapshotToHistory } from "../fsutil.js";
import { readMemoryLimits, type Limits } from "../hermesConfig.js";
import type { Logger } from "../log.js";
import { charCount, entryKey, maxEntryChars, MemoryDecodeError, parseMemoryFile, serializeEntries } from "../memory/format.js";
import { openMemoryLock, type LockOptions } from "../memory/lock.js";
import { mergeEntries } from "../memory/merge.js";
import { MEMORY_FILES, type MemoryFile } from "../paths.js";
import type { HubClient, Manifest } from "./hub.js";

type Side = { exists: boolean; sha: string; bytes: Buffer; entries: string[] };

export type MemoryPlan =
  | { file: MemoryFile; kind: "none" }
  | { file: MemoryFile; kind: "skip"; why: string }
  | {
      file: MemoryFile;
      kind: "adopt" | "copy-down" | "copy-up" | "hub-wins" | "merge" | "over-limit";
      local: Side;
      remote: Side;
      result: Buffer;
      /** Entries only the local side had (first-sync hub-wins: parked, not merged). */
      localOnly: string[];
      pushRemote: boolean;
      writeLocal: boolean;
      chars: number;
      limit: number;
      stats: { added: number; removed: number; nearDuplicates: Array<[string, string]> };
    };

const absentSide: Side = { exists: false, sha: ABSENT, bytes: Buffer.alloc(0), entries: [] };

export function memoryBasePath(s: Settings, f: MemoryFile): string {
  return path.join(s.baseDir, ...f.split("/"));
}

async function readBase(s: Settings, f: MemoryFile): Promise<string[] | null> {
  try {
    return parseMemoryFile(await readFile(memoryBasePath(s, f)));
  } catch {
    return null;
  }
}

export async function writeBase(s: Settings, f: MemoryFile, bytes: Uint8Array): Promise<void> {
  await atomicWrite(memoryBasePath(s, f), bytes, 0o600);
}

/** Read the local memory file under Hermes's lock and release it immediately. */
async function readLocal(s: Settings, f: MemoryFile, lock: LockOptions): Promise<Side | string> {
  const l = await openMemoryLock(path.join(s.hermesHome, ...f.split("/")), lock);
  if (!l.ok) return `local ${f} busy (${l.reason})`;
  await l.session.abort();
  if (!l.session.exists) return absentSide;
  try {
    return { exists: true, sha: l.session.sha256, bytes: l.session.content, entries: parseMemoryFile(l.session.content) };
  } catch (e) {
    if (e instanceof MemoryDecodeError) return `local ${f} is not valid UTF-8; left alone`;
    throw e;
  }
}

async function readRemote(hub: HubClient, m: Manifest, f: MemoryFile): Promise<Side | string> {
  const entry = m.files[f];
  if (!entry) return absentSide;
  const got = await hub.getFile(f);
  if (!got || sha256(got.data) !== entry.sha256) return `hub ${f} changed since manifest`;
  try {
    return { exists: true, sha: entry.sha256, bytes: got.data, entries: parseMemoryFile(got.data) };
  } catch (e) {
    if (e instanceof MemoryDecodeError) return `hub ${f} is not valid UTF-8; left alone`;
    throw e;
  }
}

export type GuardOptions = { now: number; busyWindowMs: number };

export async function planMemory(s: Settings, hub: HubClient, m: Manifest, lock: LockOptions = {}, guard?: GuardOptions): Promise<MemoryPlan[]> {
  const localLimits = await readMemoryLimits(s.hermesHome);
  const plans: MemoryPlan[] = [];
  for (const file of MEMORY_FILES) plans.push(await planOne(s, hub, m, file, localLimits, lock, guard));
  return plans;
}

function limitFor(f: MemoryFile, a: Limits, b: Limits): number {
  return f === "memories/USER.md" ? Math.min(a.user, b.user) : Math.min(a.memory, b.memory);
}

async function planOne(
  s: Settings, hub: HubClient, m: Manifest, file: MemoryFile, localLimits: Limits, lock: LockOptions, guard?: GuardOptions,
): Promise<MemoryPlan> {
  // SPEC §6.4 applies to memory too: a file modified < 2 s ago may still be mid-write by something
  // that does not take Hermes's lock (an editor, a shell append). Leave it for the next cycle.
  if (guard && guard.busyWindowMs > 0) {
    const st = await stat(path.join(s.hermesHome, ...file.split("/"))).catch(() => null);
    if (st && guard.now - st.mtimeMs < guard.busyWindowMs) return { file, kind: "skip", why: "busy (modified < 2 s ago)" };
  }
  const local = await readLocal(s, file, lock);
  if (typeof local === "string") return { file, kind: "skip", why: local };
  const remote = await readRemote(hub, m, file);
  if (typeof remote === "string") return { file, kind: "skip", why: remote };
  if (!local.exists && !remote.exists) return { file, kind: "none" };
  const base = await readBase(s, file);
  const limit = limitFor(file, localLimits, m.limits);

  let kind: "adopt" | "copy-down" | "copy-up" | "hub-wins" | "merge";
  let entries: string[];
  let localOnly: string[] = [];
  let stats: { added: number; removed: number; nearDuplicates: Array<[string, string]> } = { added: 0, removed: 0, nearDuplicates: [] };
  let result: Buffer;

  if (local.exists && remote.exists && local.sha === remote.sha) {
    kind = "adopt";
    entries = local.entries;
    result = local.bytes;
  } else if (base === null) {
    // First sync for this file: the hub wins; local-only entries are parked, not merged (§6.5).
    if (!local.exists) (kind = "copy-down"), (entries = remote.entries);
    else if (!remote.exists) (kind = "copy-up"), (entries = local.entries);
    else {
      kind = "hub-wins";
      entries = remote.entries;
      const onHub = new Set(remote.entries);
      localOnly = local.entries.filter((e) => !onHub.has(e));
    }
    result = kind === "copy-down" || kind === "hub-wins" ? remote.bytes : serializeEntries(entries);
  } else {
    // A missing file is "unchanged since base", never "every entry deleted" (§12.3).
    const l = local.exists ? local.entries : base;
    const r = remote.exists ? remote.entries : base;
    const mr = mergeEntries(base, l, r);
    kind = "merge";
    entries = mr.entries;
    stats = { added: mr.added.length, removed: mr.removed.length, nearDuplicates: mr.nearDuplicates };
    result = serializeEntries(entries);
  }

  const chars = charCount(entries);
  const over = chars > limit || maxEntryChars(entries) > limit;
  const pushRemote = !remote.exists || !result.equals(remote.bytes);
  const writeLocal = !local.exists || !result.equals(local.bytes);
  return {
    file, kind: over && (pushRemote || writeLocal) ? "over-limit" : kind, local, remote, result, localOnly,
    pushRemote, writeLocal, chars, limit, stats,
  };
}

export type MemoryApplyContext = {
  s: Settings;
  hub: HubClient;
  ledger: Ledger;
  log: Logger;
  lock: LockOptions;
  now: () => number;
  /** Records a parked file in the cycle result. */
  parked: (file: string, kind: "over-limit" | "first-sync") => void;
  skip: (path: string, why: string) => Promise<void>;
};

/** Apply one plan. Returns true if anything was written. */
export async function applyMemory(p: MemoryPlan, c: MemoryApplyContext): Promise<boolean> {
  const { s, log } = c;
  if (p.kind === "none") return false;
  if (p.kind === "skip") {
    await c.skip(p.file, p.why);
    return false;
  }
  const name = path.basename(p.file);
  const ts = Math.floor(c.now() / 1000);
  const at = new Date(c.now()).toISOString();

  // Logged once per outcome, whether or not the merge fits: an over-limit candidate holding both
  // versions is exactly when the near-duplicate is worth pruning.
  const logNearDuplicates = async () => {
    for (const [x, y] of p.stats.nearDuplicates) {
      await log.warn("near-duplicate", { path: p.file, a: entryKey(x).slice(0, 12), b: entryKey(y).slice(0, 12) });
    }
  };

  if (p.kind === "over-limit") {
    const candidateSha = sha256(p.result);
    const pending = c.ledger.list().filter((e) => e.kind === "over-limit" && e.path === p.file && !e.resolved);
    if (pending.some((e) => e.candidateSha === candidateSha)) return false; // already parked, already alerted
    await logNearDuplicates();
    c.ledger.resolveWhere((e) => e.kind === "over-limit" && e.path === p.file); // superseded by this one
    const rel = `memories/${name}-${ts}.md`;
    // The exact merged text, byte for byte what would have been written (canonical, no trailing newline).
    await atomicWrite(path.join(s.conflictsDir, ...rel.split("/")), p.result, 0o600);
    c.ledger.add({
      kind: "over-limit", path: p.file, file: rel, host: s.host, at,
      localSha: p.local.sha, remoteSha: p.remote.sha, candidateSha, chars: p.chars, limit: p.limit,
    });
    c.parked(rel, "over-limit");
    await log.warn("over-limit", { path: p.file, chars: p.chars, limit: p.limit, candidate: rel, local: p.local.sha, hub: p.remote.sha });
    return false;
  }

  await logNearDuplicates();
  if (p.pushRemote) {
    const r = await c.hub.putFile(p.file, p.result, p.remote.exists ? p.remote.sha : ABSENT);
    if (!r.ok) {
      await c.skip(p.file, `hub ${r.status}`);
      return false;
    }
  }
  if (p.writeLocal) {
    const abs = path.join(s.hermesHome, ...p.file.split("/"));
    await mkdir(path.dirname(abs), { recursive: true, mode: 0o700 });
    const l = await openMemoryLock(abs, c.lock);
    if (!l.ok) {
      await c.skip(p.file, `local busy (${l.reason}); hub already updated, next cycle finishes`);
      return p.pushRemote;
    }
    if (l.session.sha256 !== p.local.sha) {
      await l.session.abort();
      await c.skip(p.file, "changed locally during cycle (Hermes wrote); next cycle re-merges");
      return p.pushRemote;
    }
    if (l.session.exists) await snapshotToHistory(s.historyDir, p.file, l.session.content);
    const r = await l.session.commit(p.result);
    if (!r.ok) {
      await c.skip(p.file, `local commit failed (${r.reason}); next cycle re-merges`);
      return p.pushRemote;
    }
  }

  if (p.kind === "hub-wins" && p.localOnly.length > 0) {
    const rel = `memories/${name}.first-sync-${s.host}-${ts}.md`;
    await atomicWrite(path.join(s.conflictsDir, ...rel.split("/")), serializeEntries(p.localOnly), 0o600);
    c.ledger.add({ kind: "first-sync", path: p.file, file: rel, host: s.host, at });
    c.parked(rel, "first-sync");
  }
  // Both sides now hold p.result: it becomes the base, and any over-limit candidate is moot.
  const oldBase = await readFile(memoryBasePath(s, p.file)).catch(() => null);
  if (!oldBase || !oldBase.equals(p.result)) await writeBase(s, p.file, p.result);
  c.ledger.resolveWhere((e) => e.kind === "over-limit" && e.path === p.file);
  if (p.pushRemote || p.writeLocal) {
    await log.info("memory", {
      path: p.file, how: p.kind, from: p.local.sha, hub: p.remote.sha, to: sha256(p.result),
      added: p.stats.added || undefined, removed: p.stats.removed || undefined, chars: `${p.chars}/${p.limit}`,
      parkedEntries: p.localOnly.length || undefined,
    });
  }
  return p.pushRemote || p.writeLocal;
}

export function memoryDigestLines(plans: MemoryPlan[]): string[] {
  return plans.map((p) => ("local" in p ? `memory ${p.file} ${p.kind} ${p.local.sha} ${p.remote.sha} ${sha256(p.result)}` : `memory ${p.file} ${p.kind}`));
}

export function describeMemoryPlan(p: MemoryPlan): string | null {
  if (p.kind === "none") return null;
  if (p.kind === "skip") return `  memory ${p.file}: skip (${p.why})`;
  if (p.kind === "adopt" && !p.pushRemote && !p.writeLocal) return null;
  const parts = [`  memory ${p.kind.padEnd(10)} ${p.file}`, `${p.chars}/${p.limit} chars`];
  if (p.stats.added || p.stats.removed) parts.push(`+${p.stats.added} -${p.stats.removed} entries`);
  if (p.localOnly.length) parts.push(`${p.localOnly.length} local-only entries parked`);
  if (p.stats.nearDuplicates.length) parts.push(`${p.stats.nearDuplicates.length} near-duplicate pair(s)`);
  if (p.kind !== "over-limit") parts.push(`${p.pushRemote ? "push" : ""}${p.pushRemote && p.writeLocal ? "+" : ""}${p.writeLocal ? "write local" : ""}` || "base only");
  return parts.join(", ");
}

/** Whether this plan rewrites local memory in a way that drops local entries (needs --first-sync). */
export function memoryNeedsFirstSyncGate(p: MemoryPlan): boolean {
  return p.kind === "hub-wins" && p.localOnly.length > 0;
}
