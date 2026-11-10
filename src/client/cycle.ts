// One client sync cycle for skills (SPEC §4.4, §6). Memory files are left to milestone 5.
//
// Safety properties:
//  - every local write re-checks that the file still has the hash the plan saw (else skip);
//  - every pull checks the bytes against the manifest hash (else skip);
//  - every hub write carries If-Match (409/503 mean "re-diff next cycle", not an error);
//  - nothing is overwritten or deleted without a history snapshot first;
//  - a skipped action leaves its base entry alone, so the next cycle re-decides it.
import { mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Settings } from "../config.js";
import { atomicWrite, pruneEmptyDirs, sha256, snapshotToHistory, withExec } from "../fsutil.js";
import { Ledger, type ConflictKind } from "../conflicts.js";
import type { HostStatus } from "../hub/state.js";
import { nullLogger, type Logger } from "../log.js";
import { checkOnDisk } from "../paths.js";
import { HomeScanner } from "../scan.js";
import { loadBase, saveBase, type Base } from "./base.js";
import { HubClient, type Manifest } from "./hub.js";
import { category, planSkills, type Action, type BaseVer, type Ver } from "./plan.js";
import { computeScope } from "./scope.js";
import { applyMemory, describeMemoryPlan, memoryDigestLines, memoryNeedsFirstSyncGate, planMemory, type MemoryPlan } from "./memory.js";
import type { LockOptions } from "../memory/lock.js";

export class FirstSyncRequired extends Error {}
export class CycleBusy extends Error {}

export type CycleOptions = {
  dryRun?: boolean;
  firstSync?: boolean;
  hub?: HubClient;
  logger?: Logger;
  print?: (line: string) => void;
  now?: () => number;
  busyWindowMs?: number;
  /** Daemon mode: do not log "0 changes" for every quiet cycle (status.json lastCycleAt records it). */
  quietNoop?: boolean;
  /** Memory lock timeouts (default 5 s each). */
  lock?: Omit<LockOptions, "python">;
};

export type CycleResult = {
  firstSync: boolean;
  dryRun: boolean;
  counts: Record<string, number>;
  changes: number;
  conflicts: string[];
  /** Parked files that are expected (first-sync hub-wins): kept for review, never alert. */
  info: string[];
  skipped: Array<{ path: string; why: string }>;
  excluded: { localDot: number; hubDot: number | null };
  baseSaved: boolean;
  memory: MemoryPlan[];
};

const FIRST_SYNC_PLAN = "first-sync-plan.json";

function planDigest(actions: Action[]): string {
  const norm = actions.map((a) => {
    const v = (x: Ver | null | undefined) => (x ? `${x.sha256}:${x.exec ? 1 : 0}` : "-");
    switch (a.kind) {
      case "pull": return `pull ${a.path} ${a.why} ${v(a.local)} ${v(a.remote)}`;
      case "push": return `push ${a.path} ${a.why} ${v(a.local)} ${v(a.remote)}`;
      case "delete-local": case "park-local": return `${a.kind} ${a.path} ${v(a.local)}`;
      case "delete-remote": return `${a.kind} ${a.path} ${v(a.remote)}`;
      case "adopt": return `adopt ${a.path} ${a.ver.sha256}:${a.ver.exec ? 1 : 0}`;
      default: return `${a.kind} ${a.path}`;
    }
  });
  return sha256(Buffer.from(norm.join("\n")));
}

/** Single-instance guard for cycles (once vs. daemon). mkdir is atomic; a dead owner's lock is reclaimed. */
export async function acquireCycleLock(stateDir: string): Promise<() => Promise<void>> {
  const dir = path.join(stateDir, "cycle.lock");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(dir);
      await writeFile(path.join(dir, "pid"), String(process.pid));
      return async () => {
        await rm(dir, { recursive: true, force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(await readFile(path.join(dir, "pid"), "utf8").catch(() => "0"));
      let alive = false;
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      if (alive) throw new CycleBusy(`another hsync cycle is running (pid ${pid})`);
      await rm(dir, { recursive: true, force: true });
    }
  }
  throw new CycleBusy("could not take the cycle lock");
}

function toVers(files: Record<string, { sha256: string; exec: boolean; mtime: number }>): Map<string, Ver> {
  const m = new Map<string, Ver>();
  for (const [p, f] of Object.entries(files)) if (p.startsWith("skills/")) m.set(p, { sha256: f.sha256, exec: f.exec, mtime: f.mtime });
  return m;
}

export async function readClientStatus(s: Settings): Promise<HostStatus> {
  try {
    return JSON.parse(await readFile(path.join(s.stateDir, "status.json"), "utf8")) as HostStatus;
  } catch {
    return { host: s.host, conflicts: 0, overLimit: 0, lastSync: null, lastError: null };
  }
}

/** Record this client's status locally and report it to the hub (best effort). */
export async function reportStatus(s: Settings, hub: HubClient | null, patch: Partial<HostStatus>): Promise<HostStatus> {
  const prev = await readClientStatus(s);
  const c = (await Ledger.load(s.stateDir, s.conflictsDir)).counts();
  const st: HostStatus = { ...prev, host: s.host, conflicts: c.conflicts, overLimit: c.overLimit, ...patch };
  await atomicWrite(path.join(s.stateDir, "status.json"), Buffer.from(JSON.stringify(st, null, 2) + "\n"), 0o600);
  if (hub) await hub.putStatus(st).catch(() => undefined);
  return st;
}

export async function runCycle(s: Settings, o: CycleOptions = {}): Promise<CycleResult> {
  if (s.role !== "client") throw new Error(`state dir is configured as ${s.role}; cycles run on the client`);
  const log = o.logger ?? nullLogger;
  const print = o.print ?? (() => undefined);
  const now = o.now ?? (() => Date.now());
  const release = await acquireCycleLock(s.stateDir);
  try {
    let hub = o.hub;
    if (!hub) {
      if (!s.hubUrl) throw new Error("config.json has no hubUrl");
      hub = new HubClient(s.hubUrl, (await readFile(s.tokenPath, "utf8")).trim());
    }
    const base = await loadBase(s.baseDir);
    const firstSync = base === null;
    const manifest: Manifest = await hub.manifest();
    const scan = await new HomeScanner(s.hermesHome, s.bundledSkillsDir).scan();
    const local = toVers(scan.files);
    const remote = toVers(manifest.files);
    const scope = computeScope(
      { files: new Set(local.keys()), pristineDirs: new Set(scan.bundledPristine), pristineLoose: new Set(scan.bundledPristineLoose) },
      { files: new Set(remote.keys()), pristineDirs: new Set(manifest.bundledPristine), pristineLoose: new Set(manifest.bundledPristineLoose) },
      { dirs: new Set(base?.scopeDirs ?? []), loose: new Set(base?.scopeLoose ?? []) },
    );
    const baseMap = base ? new Map(Object.entries(base.skills)) : null;
    const actions = planSkills({
      local, remote, base: baseMap, inScope: scope.inScope, owner: scope.owner, remoteDirs: scope.remoteDirs,
      now: now(), busyWindowMs: o.busyWindowMs,
    });

    const lockOpts: LockOptions = { ...o.lock, python: s.python };
    const memPlans = await planMemory(s, hub, manifest, lockOpts, { now: now(), busyWindowMs: o.busyWindowMs ?? 2000 });
    // The first sync, and any memory first sync that would set local entries aside, only runs as
    // the reviewed plan of a dry-run (SPEC §6.5).
    const gated = firstSync || memPlans.some(memoryNeedsFirstSyncGate);
    if (gated && !o.dryRun && !o.firstSync) {
      throw new FirstSyncRequired(
        firstSync
          ? 'no base snapshot yet: run "hsync once --dry-run" to review the first sync, then "hsync once --first-sync"'
          : 'memory first sync would set local entries aside: review with "hsync once --dry-run", then run "hsync once --first-sync"',
      );
    }
    if (!gated && o.firstSync) throw new FirstSyncRequired("--first-sync given but nothing needs a first sync");

    const counts: Record<string, number> = {};
    for (const a of actions) counts[category(a)] = (counts[category(a)] ?? 0) + 1;
    const result: CycleResult = {
      firstSync, dryRun: !!o.dryRun, counts, changes: 0, conflicts: [], info: [], skipped: [],
      excluded: { localDot: scan.excludedCount, hubDot: manifest.excludedCount ?? null }, baseSaved: false, memory: memPlans,
    };
    const digest = sha256(Buffer.from([planDigest(actions), ...memoryDigestLines(memPlans)].join("\n")));
    const planFile = path.join(s.stateDir, FIRST_SYNC_PLAN);

    if (o.dryRun) {
      print(`${firstSync ? "first sync" : "sync"} plan against hub ${manifest.host} (${s.hubUrl ?? "hub"}), hermes home ${s.hermesHome}`);
      for (const a of actions) {
        if (a.kind === "excluded" || a.kind === "adopt" || a.kind === "forget") continue;
        print(`  ${category(a).padEnd(16)} ${a.path}${"why" in a ? `  (${a.why})` : ""}`);
      }
      const order = firstSync
        ? ["copy-down", "copy-up", "identical", "hub-wins", "excluded-bundled", "defer"]
        : ["pull", "push", "delete-local", "delete-remote", "conflict", "identical", "defer", "excluded-bundled"];
      const line = order.map((k) => `${k}=${counts[k] ?? 0}`).join(" ");
      print(`counts: ${line} excluded-dot(local)=${scan.excludedCount} excluded-dot(hub)=${manifest.excludedCount ?? "n/a"}`);
      for (const p of memPlans) {
        const d = describeMemoryPlan(p);
        if (d) print(d);
      }
      if (gated) {
        await atomicWrite(planFile, Buffer.from(JSON.stringify({ digest, at: new Date(now()).toISOString(), counts }, null, 2) + "\n"), 0o600);
        print('to apply exactly this plan: hsync once --first-sync');
      }
      return result;
    }

    if (gated) {
      let saved: { digest?: string } = {};
      try {
        saved = JSON.parse(await readFile(planFile, "utf8")) as { digest?: string };
      } catch {
        throw new FirstSyncRequired('run "hsync once --dry-run" first; --first-sync applies the plan it showed');
      }
      if (saved.digest !== digest) {
        throw new FirstSyncRequired('the plan changed since the last dry-run; run "hsync once --dry-run" again and review it');
      }
    }

    const skillsRoot = path.join(s.hermesHome, "skills");
    const abs = (p: string) => path.join(s.hermesHome, ...p.split("/"));
    const nextBase = new Map<string, BaseVer>(baseMap ?? []);
    const ts = () => Math.floor(now() / 1000);
    const skip = async (p: string, why: string) => {
      result.skipped.push({ path: p, why });
      await log.info("skip", { path: p, why });
    };

    /** Local bytes if the file still has `sha`; null if it changed or vanished. */
    const readLocal = async (p: string, sha: string): Promise<Buffer | null> => {
      const d = await checkOnDisk(s.hermesHome, p);
      if (!d.ok || !d.exists) return null;
      const data = await readFile(d.abs);
      return sha256(data) === sha ? data : null;
    };

    const ledger = await Ledger.load(s.stateDir, s.conflictsDir);
    const park = async (p: string, data: Uint8Array, host: string, kind: ConflictKind): Promise<string> => {
      // conflicts/skills/<path within skills/>.conflict-<host>-<ts> (SPEC §6.1)
      const dest = path.join(s.conflictsDir, ...`${p}.conflict-${host}-${ts()}`.split("/"));
      await atomicWrite(dest, data, 0o600);
      const file = path.relative(s.conflictsDir, dest).split(path.sep).join("/");
      ledger.add({ kind, path: p, file, host, at: new Date(now()).toISOString() });
      (kind === "first-sync" ? result.info : result.conflicts).push(file);
      return dest;
    };
    /** Undo a park whose action did not go through. */
    const unpark = async (dest: string) => {
      await rm(dest, { force: true });
      const file = path.relative(s.conflictsDir, dest).split(path.sep).join("/");
      ledger.remove(file);
      result.conflicts = result.conflicts.filter((f) => f !== file);
      result.info = result.info.filter((f) => f !== file);
    };

    /** Replace or create a local file, provided it is still exactly `expect`. */
    const writeLocal = async (p: string, data: Uint8Array, exec: boolean, expect: Ver | null): Promise<boolean> => {
      const d = await checkOnDisk(s.hermesHome, p);
      if (!d.ok) { await skip(p, `refused: ${d.reason}`); return false; }
      if (d.exists) {
        if (!expect || sha256(await readFile(d.abs)) !== expect.sha256) { await skip(p, "changed locally during cycle"); return false; }
        await snapshotToHistory(s.historyDir, p, d.abs);
      } else if (expect) {
        { await skip(p, "vanished locally during cycle"); return false; }
      }
      const mode = d.exists ? withExec(d.stat.mode, exec) : exec ? 0o755 : 0o644;
      await atomicWrite(abs(p), data, mode);
      return true;
    };

    const removeLocal = async (p: string, expect: Ver): Promise<boolean> => {
      const d = await checkOnDisk(s.hermesHome, p);
      if (!d.ok || !d.exists) { await skip(p, "vanished locally during cycle"); return false; }
      if (sha256(await readFile(d.abs)) !== expect.sha256) { await skip(p, "changed locally during cycle"); return false; }
      await snapshotToHistory(s.historyDir, p, d.abs);
      await unlink(d.abs);
      await pruneEmptyDirs(path.dirname(d.abs), skillsRoot);
      return true;
    };

    for (const a of actions) {
      const p = a.path;
      switch (a.kind) {
        case "adopt":
          nextBase.set(p, a.ver);
          break;
        case "forget":
        case "excluded":
          nextBase.delete(p);
          break;
        case "defer":
          await skip(p, "busy (modified < 2 s ago)");
          break;
        case "pull": {
          const got = await hub.getFile(p);
          if (!got || got.sha256 !== a.remote.sha256 || sha256(got.data) !== a.remote.sha256) {
            await skip(p, "changed on hub since manifest");
            break;
          }
          let parked: string | undefined;
          if (a.parkLocal && a.local) {
            const mine = await readLocal(p, a.local.sha256);
            if (!mine) {
              await skip(p, "changed locally during cycle");
              break;
            }
            parked = await park(p, mine, s.host, a.why === "first-sync-hub-wins" ? "first-sync" : "conflict");
          }
          if (!(await writeLocal(p, got.data, a.remote.exec, a.local))) {
            if (parked) await unpark(parked);
            break;
          }
          nextBase.set(p, { sha256: a.remote.sha256, exec: a.remote.exec });
          result.changes++;
          await log.info(a.parkLocal ? "conflict" : "pull", {
            path: p, why: a.why, from: a.local?.sha256 ?? "absent", to: a.remote.sha256,
            loser: parked ? path.relative(s.conflictsDir, parked) : undefined,
          });
          break;
        }
        case "push": {
          const data = await readLocal(p, a.local.sha256);
          if (!data) {
            await skip(p, "changed locally during cycle");
            break;
          }
          let parked: string | undefined;
          if (a.parkRemote && a.remote) {
            const theirs = await hub.getFile(p);
            if (!theirs || theirs.sha256 !== a.remote.sha256) {
              await skip(p, "changed on hub since manifest");
              break;
            }
            parked = await park(p, theirs.data, manifest.host, "conflict");
          }
          const r = await hub.putFile(p, data, a.remote ? a.remote.sha256 : "absent", a.local.exec);
          if (!r.ok) {
            if (parked) await unpark(parked);
            await skip(p, `hub ${r.status}`);
            break;
          }
          nextBase.set(p, { sha256: a.local.sha256, exec: a.local.exec });
          result.changes++;
          await log.info(a.parkRemote ? "conflict" : "push", {
            path: p, why: a.why, from: a.remote?.sha256 ?? "absent", to: a.local.sha256,
            loser: parked ? path.relative(s.conflictsDir, parked) : undefined,
          });
          break;
        }
        case "delete-local":
          if (await removeLocal(p, a.local)) {
            nextBase.delete(p);
            result.changes++;
            await log.info("delete-local", { path: p, sha: a.local.sha256 });
          }
          break;
        case "delete-remote": {
          const r = await hub.deleteFile(p, a.remote.sha256);
          if (!r.ok) {
            await skip(p, `hub ${r.status}`);
            break;
          }
          nextBase.delete(p);
          result.changes++;
          await log.info("delete-remote", { path: p, sha: a.remote.sha256 });
          break;
        }
        case "park-local": {
          const mine = await readLocal(p, a.local.sha256);
          if (!mine) {
            await skip(p, "changed locally during cycle");
            break;
          }
          const parked = await park(p, mine, s.host, "first-sync");
          if (!(await removeLocal(p, a.local))) {
            await unpark(parked);
            break;
          }
          nextBase.delete(p);
          result.changes++;
          await log.info("conflict", { path: p, why: a.why, from: a.local.sha256, to: "absent", loser: path.relative(s.conflictsDir, parked) });
          break;
        }
      }
    }

    // First sync is all-or-nothing for the base: if anything was skipped, the next run re-plans
    // from scratch under the first-sync rules (they are idempotent for what already succeeded).
    if (!firstSync || result.skipped.length === 0) {
      const b: Omit<Base, "version" | "updatedAt"> = {
        skills: Object.fromEntries([...nextBase].sort(([x], [y]) => (x < y ? -1 : 1))),
        scopeDirs: scope.scopeDirs,
        scopeLoose: scope.scopeLoose,
      };
      await saveBase(s.baseDir, b);
      result.baseSaved = true;
    }

    // Memory after skills. Memory bases are per file and advance only when both sides agree.
    for (const p of memPlans) {
      const wrote = await applyMemory(p, {
        s, hub, ledger, log, lock: lockOpts, now,
        parked: (file, kind) => (kind === "first-sync" ? result.info : result.conflicts).push(file),
        skip,
      });
      if (wrote) result.changes++;
    }
    if (gated && result.skipped.length === 0) await rm(planFile, { force: true });
    await ledger.save();
    for (const c of result.conflicts) await log.warn("conflict-file", { file: c });
    for (const c of result.info) await log.info("first-sync-parked", { file: c });
    if (!(o.quietNoop && result.changes === 0 && result.skipped.length === 0 && result.conflicts.length === 0)) {
      await log.info(result.changes === 0 ? "0 changes" : "cycle", {
        changes: result.changes, skipped: result.skipped.length || undefined, conflicts: result.conflicts.length || undefined,
      });
    }
    await reportStatus(s, hub, {
      lastSync: firstSync && !result.baseSaved ? null : new Date(now()).toISOString(),
      lastError: firstSync && !result.baseSaved ? `first sync incomplete: ${result.skipped.length} skipped` : null,
      lastCycleAt: new Date(now()).toISOString(),
      hubReachable: true,
    });
    return result;
  } finally {
    await release();
  }
}

