// Shared file primitives: hashing, atomic replace, history snapshots (SPEC §5.4, §6.2, §12.3).
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, open, readdir, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export const ABSENT = "absent";

/** Write `data` to a temp file in the target's directory, fsync, chmod, rename into place. */
export async function atomicWrite(target: string, data: Uint8Array, mode: number): Promise<void> {
  const dir = path.dirname(target);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.hsync_${path.basename(target)}.${randomBytes(6).toString("hex")}`);
  const fh = await open(tmp, "wx", 0o600);
  try {
    await fh.writeFile(data);
    await fh.chmod(mode);
    await fh.sync();
  } catch (e) {
    await fh.close();
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
  await fh.close();
  try {
    await rename(tmp, target);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
  await fsyncDir(dir);
}

export async function fsyncDir(dir: string): Promise<void> {
  try {
    const fh = await open(dir, "r");
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch {
    // best effort (some filesystems refuse fsync on directories)
  }
}

/**
 * Copy the current file to <historyDir>/<rel>.<unix-ts>[.<n>] before it is overwritten or deleted.
 * Never overwrites an earlier snapshot. Returns the snapshot path.
 */
export async function snapshotToHistory(historyDir: string, rel: string, source: string | Uint8Array): Promise<string> {
  const base = path.join(historyDir, ...rel.split("/"));
  await mkdir(path.dirname(base), { recursive: true, mode: 0o700 });
  const ts = Math.floor(Date.now() / 1000);
  for (let n = 0; ; n++) {
    const dest = `${base}.${ts}${n ? `.${n}` : ""}`;
    try {
      if (typeof source === "string") await copyFile(source, dest, 1 /* COPYFILE_EXCL */);
      else await writeFile(dest, source, { flag: "wx", mode: 0o600 });
      return dest;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw e;
    }
  }
}

/** Remove now-empty directories from `start` upward, stopping at (and never removing) `stopAt`. */
export async function pruneEmptyDirs(start: string, stopAt: string): Promise<void> {
  let cur = start;
  const stop = path.resolve(stopAt);
  while (path.resolve(cur).startsWith(stop + path.sep)) {
    try {
      if ((await readdir(cur)).length > 0) return;
      await rmdir(cur);
    } catch {
      return;
    }
    cur = path.dirname(cur);
  }
}

export function isExec(mode: number): boolean {
  return (mode & 0o100) !== 0;
}

/** Keep the local mode but set or clear exec bits (user always; group/other where they can read). */
export function withExec(mode: number, exec: boolean): number {
  const perm = mode & 0o777;
  if (!exec) return perm & ~0o111;
  let m = perm | 0o100;
  if (perm & 0o040) m |= 0o010;
  if (perm & 0o004) m |= 0o001;
  return m;
}

export async function fileMtimeMs(p: string): Promise<number | null> {
  try {
    return (await stat(p)).mtimeMs;
  } catch {
    return null;
  }
}
