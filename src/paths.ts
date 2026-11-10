// Allowlist and path safety (SPEC §3). Pure classification first, then an on-disk check that
// refuses symlinks anywhere on the path and files over 1 MB.
import { lstat } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";

export const MEMORY_FILES = ["memories/MEMORY.md", "memories/USER.md"] as const;
export type MemoryFile = (typeof MEMORY_FILES)[number];
export const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PATH_LENGTH = 1024;

/** Segment names never synced inside skills/ (SPEC §3.2; mirrors Hermes EXCLUDED_SKILL_DIRS minus the dot-dirs). */
const SKILL_EXCLUDED_SEGMENTS = new Set(["venv", "node_modules", "site-packages", "__pycache__"]);

export type PathClass =
  | { kind: "memory"; rel: MemoryFile }
  | { kind: "skill"; rel: string }
  | { kind: "rejected"; reason: string };

function reject(reason: string): PathClass {
  return { kind: "rejected", reason };
}

/**
 * Classify a path relative to HERMES_HOME. Never normalizes: any input that is not already a clean
 * relative POSIX path is rejected, so "a/../b" can never be smuggled into "b".
 */
export function classifyPath(input: unknown): PathClass {
  if (typeof input !== "string") return reject("not a string");
  if (input.length === 0) return reject("empty path");
  if (input.length > MAX_PATH_LENGTH) return reject("path too long");
  // Control characters (including NUL, CR, LF) never belong in a synced name and would corrupt logs.
  if (/[\u0000-\u001f\u007f]/.test(input)) return reject("control character in path");
  if (input.includes("\\")) return reject("backslash in path");
  if (input.startsWith("/") || /^[A-Za-z]:/.test(input)) return reject("absolute path");
  if (input.startsWith("~")) return reject("home-relative path");

  const parts = input.split("/");
  for (const p of parts) {
    if (p === "") return reject("empty path segment");
    if (p === "." || p === "..") return reject("dot segment");
  }

  if ((MEMORY_FILES as readonly string[]).includes(input)) return { kind: "memory", rel: input as MemoryFile };

  if (parts[0] !== "skills" || parts.length < 2) return reject("not in allowlist");
  const base = parts[parts.length - 1]!;
  for (const p of parts.slice(1)) {
    if (p.startsWith(".")) return reject("hidden segment under skills/");
    if (SKILL_EXCLUDED_SEGMENTS.has(p)) return reject(`excluded segment ${p}`);
  }
  if (base.endsWith(".pyc") || base.endsWith(".pyo")) return reject("bytecode file");
  if (base.endsWith(".lock")) return reject("lock file");
  if (base.includes(".bak.")) return reject("backup file");
  return { kind: "skill", rel: input };
}

export function isAllowed(input: unknown): boolean {
  return classifyPath(input).kind !== "rejected";
}

export type DiskCheck =
  | { ok: true; exists: true; stat: Stats; abs: string }
  | { ok: true; exists: false; abs: string }
  | { ok: false; reason: string };

/**
 * Check an allowlisted path on disk under `home`. Every component is lstat'ed, so a symlinked
 * directory anywhere on the path is refused (not just a symlinked leaf). A missing leaf (or missing
 * parent dirs) is fine for writes and reported as exists:false.
 */
export async function checkOnDisk(home: string, rel: string): Promise<DiskCheck> {
  const cls = classifyPath(rel);
  if (cls.kind === "rejected") return { ok: false, reason: cls.reason };
  if (!path.isAbsolute(home)) return { ok: false, reason: "hermes home is not absolute" };

  const parts = rel.split("/");
  let cur = home;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    let st: Stats;
    try {
      st = await lstat(cur);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, exists: false, abs: path.join(home, ...parts) };
      return { ok: false, reason: `lstat failed: ${(e as NodeJS.ErrnoException).code ?? "error"}` };
    }
    if (st.isSymbolicLink()) return { ok: false, reason: "symlink on path" };
    const last = i === parts.length - 1;
    if (!last && !st.isDirectory()) return { ok: false, reason: "path component is not a directory" };
    if (last) {
      if (!st.isFile()) return { ok: false, reason: "not a regular file" };
      if (st.size > MAX_FILE_BYTES) return { ok: false, reason: "file over 1 MB" };
      return { ok: true, exists: true, stat: st, abs: cur };
    }
  }
  /* c8 ignore next */
  return { ok: false, reason: "unreachable" };
}
