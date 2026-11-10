// `hsync conflicts`: list parked files, acknowledge them, or apply a pruned memory candidate.
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Settings } from "../config.js";
import { Ledger, type ConflictEntry } from "../conflicts.js";
import { ABSENT, sha256, snapshotToHistory } from "../fsutil.js";
import { readMemoryLimits } from "../hermesConfig.js";
import type { Logger } from "../log.js";
import { charCount, maxEntryChars, MemoryDecodeError, parseMemoryFile, serializeEntries } from "../memory/format.js";
import { openMemoryLock, type LockOptions } from "../memory/lock.js";
import type { MemoryFile } from "../paths.js";
import { acquireCycleLock } from "./cycle.js";
import type { HubClient } from "./hub.js";
import { writeBase } from "./memory.js";

export class ApplyError extends Error {}

export function describeEntry(l: Ledger, e: ConflictEntry): string {
  const state = e.resolved ? "resolved" : e.acked ? "acked" : e.kind === "first-sync" ? "info" : l.isOpen(e) ? "OPEN" : "file removed";
  const extra = e.kind === "over-limit" && e.chars !== undefined ? ` ${e.chars}/${e.limit} chars` : "";
  return `${e.id}  ${state.padEnd(12)} ${e.kind.padEnd(10)} ${e.path}${extra}  -> conflicts/${e.file}`;
}

/**
 * Apply an over-limit candidate (usually after pruning entries in it): both sides get exactly the
 * candidate and it becomes the base, so pruned entries stay deleted. Refused if either side
 * changed since the candidate was made.
 */
export async function applyCandidate(s: Settings, hub: HubClient, id: string, log: Logger, lock: LockOptions = {}): Promise<string> {
  const release = await acquireCycleLock(s.stateDir);
  try {
    const ledger = await Ledger.load(s.stateDir, s.conflictsDir);
    const e = ledger.get(id);
    if (!e) throw new ApplyError(`no conflict with id "${id}"`);
    if (e.kind !== "over-limit") throw new ApplyError(`${e.id} is a ${e.kind} item; only over-limit memory candidates can be applied`);
    if (e.resolved) throw new ApplyError(`${e.id} is already resolved`);
    const file = e.path as MemoryFile;

    let entries: string[];
    try {
      entries = parseMemoryFile(await readFile(path.join(s.conflictsDir, ...e.file.split("/"))));
    } catch (err) {
      if (err instanceof MemoryDecodeError) throw new ApplyError("candidate is not valid UTF-8");
      throw err;
    }
    const result = serializeEntries(entries); // accepts hand-edited layout; writes canonical bytes

    const manifest = await hub.manifest();
    const local = await readMemoryLimits(s.hermesHome);
    const limit = file === "memories/USER.md" ? Math.min(local.user, manifest.limits.user) : Math.min(local.memory, manifest.limits.memory);
    const chars = charCount(entries);
    if (chars > limit || maxEntryChars(entries) > limit) {
      throw new ApplyError(`candidate is still over the limit (${chars}/${limit} chars); prune more entries`);
    }
    const remoteSha = manifest.files[file]?.sha256 ?? ABSENT;
    if (remoteSha !== e.remoteSha) throw new ApplyError(`${file} changed on the hub since this candidate; run "hsync once" for a fresh one`);

    const abs = path.join(s.hermesHome, ...file.split("/"));
    const peek = await openMemoryLock(abs, { ...lock, python: s.python });
    if (!peek.ok) throw new ApplyError(`local ${file} is busy (${peek.reason}); try again`);
    await peek.session.abort();
    if (peek.session.sha256 !== e.localSha) throw new ApplyError(`local ${file} changed since this candidate; run "hsync once" for a fresh one`);

    if (sha256(result) !== remoteSha) {
      const r = await hub.putFile(file, result, remoteSha);
      if (!r.ok) throw new ApplyError(`hub refused the write (${r.status}); run "hsync once" and try again`);
    }
    if (sha256(result) !== e.localSha) {
      const l = await openMemoryLock(abs, { ...lock, python: s.python });
      if (!l.ok) throw new ApplyError(`local ${file} is busy (${l.reason}); the hub has the candidate, the next cycle finishes`);
      if (l.session.sha256 !== e.localSha) {
        await l.session.abort();
        throw new ApplyError(`local ${file} changed meanwhile; the hub has the candidate, the next cycle merges`);
      }
      if (l.session.exists) await snapshotToHistory(s.historyDir, file, l.session.content);
      const r = await l.session.commit(result);
      if (!r.ok) throw new ApplyError(`local commit failed (${r.reason}); the next cycle merges`);
    }
    await writeBase(s, file, result);
    ledger.resolveWhere((x) => x.kind === "over-limit" && x.path === file);
    await ledger.save();
    await log.info("memory-apply", { path: file, candidate: e.file, to: sha256(result), chars: `${chars}/${limit}` });
    return `${file} is now the applied candidate (${chars}/${limit} chars) on both sides`;
  } finally {
    await release();
  }
}
