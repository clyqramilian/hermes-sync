// `hsync restore` (SPEC §10.3): put a history snapshot back.
//
// History files are <history>/<synced path>.<unix-ts>[.<n>], written before every overwrite and
// delete. Restoring writes the snapshot over the current file on THIS machine, as a local edit:
// the current version is snapshotted first, memory goes through Hermes's lock, and the next sync
// cycle propagates it to the other machine like any other edit (for memory: as entry adds and
// removals relative to the base). Nothing outside the sync allowlist can be restored.
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Settings } from "./config.js";
import { atomicWrite, sha256, snapshotToHistory } from "./fsutil.js";
import type { Logger } from "./log.js";
import { MemoryDecodeError, parseMemoryFile } from "./memory/format.js";
import { openMemoryLock } from "./memory/lock.js";
import { checkOnDisk, classifyPath } from "./paths.js";

export class RestoreError extends Error {}

export type Snapshot = { file: string; abs: string; rel: string; ts: number; size: number };

/** Map a history file (absolute, or relative to the history dir) to the synced path it came from. */
export function parseHistoryFile(historyDir: string, file: string): { abs: string; rel: string; ts: number } {
  const abs = path.resolve(historyDir, file);
  const inside = path.relative(historyDir, abs);
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) throw new RestoreError(`${file} is not inside ${historyDir}`);
  const posix = inside.split(path.sep).join("/");
  const m = /^(.+)\.(\d{9,11})(?:\.(\d+))?$/.exec(posix);
  if (!m) throw new RestoreError(`${file} is not a history snapshot (<path>.<unix-ts>)`);
  const rel = m[1]!;
  const c = classifyPath(rel);
  if (c.kind === "rejected") throw new RestoreError(`${rel} is not a synced path (${c.reason})`);
  return { abs, rel, ts: Number(m[2]) };
}

export async function listSnapshots(historyDir: string, filter?: string): Promise<Snapshot[]> {
  const out: Snapshot[] = [];
  async function walk(dir: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) {
        try {
          const h = parseHistoryFile(historyDir, p);
          if (filter && h.rel !== filter && !h.rel.startsWith(filter.replace(/\/?$/, "/"))) continue;
          out.push({ file: path.relative(historyDir, p).split(path.sep).join("/"), abs: p, rel: h.rel, ts: h.ts, size: (await stat(p)).size });
        } catch {
          // not a snapshot
        }
      }
    }
  }
  await walk(historyDir);
  return out.sort((a, b) => b.ts - a.ts || (a.file < b.file ? 1 : -1));
}

export async function restoreSnapshot(s: Settings, file: string, log: Logger, o: { dryRun?: boolean } = {}): Promise<string> {
  const h = parseHistoryFile(s.historyDir, file);
  let data: Buffer;
  try {
    data = await readFile(h.abs);
  } catch {
    throw new RestoreError(`cannot read ${h.abs}`);
  }
  const disk = await checkOnDisk(s.hermesHome, h.rel);
  if (!disk.ok) throw new RestoreError(`refusing to write ${h.rel}: ${disk.reason}`);
  const when = new Date(h.ts * 1000).toISOString();

  if (classifyPath(h.rel).kind === "memory") {
    try {
      parseMemoryFile(data);
    } catch (e) {
      if (e instanceof MemoryDecodeError) throw new RestoreError("snapshot is not valid UTF-8; not restoring it as a memory file");
      throw e;
    }
    const l = await openMemoryLock(path.join(s.hermesHome, ...h.rel.split("/")), { python: s.python });
    if (!l.ok) throw new RestoreError(`${h.rel} is busy (${l.reason}); try again`);
    if (l.session.exists && sha256(l.session.content) === sha256(data)) {
      await l.session.abort();
      return `${h.rel} already matches the snapshot from ${when}; nothing to do`;
    }
    if (o.dryRun) {
      await l.session.abort();
      return `would restore ${h.rel} from ${when} (${data.length} bytes); the current version would be snapshotted first`;
    }
    const keep = l.session.exists ? await snapshotToHistory(s.historyDir, h.rel, l.session.content) : null;
    const r = await l.session.commit(data);
    if (!r.ok) throw new RestoreError(`could not write ${h.rel} (${r.reason}); nothing changed`);
    await log.info("restore", { path: h.rel, from: path.basename(h.abs), kept: keep ? path.basename(keep) : undefined, sha: sha256(data) });
    return `restored ${h.rel} from ${when}${keep ? `; the previous version is in history as ${path.relative(s.historyDir, keep)}` : ""}`;
  }

  if (disk.exists && sha256(await readFile(disk.abs)) === sha256(data)) return `${h.rel} already matches the snapshot from ${when}; nothing to do`;
  if (o.dryRun) return `would restore ${h.rel} from ${when} (${data.length} bytes); the current version would be snapshotted first`;
  const keep = disk.exists ? await snapshotToHistory(s.historyDir, h.rel, disk.abs) : null;
  await atomicWrite(path.join(s.hermesHome, ...h.rel.split("/")), data, disk.exists ? disk.stat.mode & 0o777 : 0o644);
  await log.info("restore", { path: h.rel, from: path.basename(h.abs), kept: keep ? path.basename(keep) : undefined, sha: sha256(data) });
  return `restored ${h.rel} from ${when}${keep ? `; the previous version is in history as ${path.relative(s.historyDir, keep)}` : " (it did not exist)"}`;
}
