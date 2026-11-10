// Bundled-skill provenance (SPEC §3.4, docs/DISCOVERY.md §7). TypeScript ports of:
//   tools/skills_sync.py        _read_manifest, dir_hash, _matches_origin_hash
//   tools/skills_sync_optional  _is_runtime_cache
//   tools/skill_usage.py        read_skill_name
//   agent/skill_utils.py        EXCLUDED_SKILL_DIRS, is_excluded_skill_path, is_skill_support_path
// They must agree with the Python byte for byte; test/bundled.test.ts checks that against Hermes itself.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  codePointSlice, decodeUtf8Sig, pyComparePartLists, pySplitlines, pyStrip, pyStripChars, universalNewlines,
} from "../pystr.js";

export const EXCLUDED_SKILL_DIRS = new Set([
  ".git", ".github", ".hub", ".archive", ".curator_backups", ".locks", ".hermes-dist",
  ".venv", "venv", "node_modules", "site-packages", "__pycache__",
  ".tox", ".nox", ".pytest_cache", ".mypy_cache", ".ruff_cache",
]);
export const SKILL_SUPPORT_DIRS = new Set(["references", "templates", "assets", "scripts"]);
const RUNTIME_CACHE_DIRS = new Set(["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]);

/** `.bundled_manifest`: `{name: originHash}`; v1 bare-name lines map to "" (Hermes: "migrates next sync"). */
export function parseBundledManifest(buf: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  const text = universalNewlines(decodeUtf8Sig(buf, { fatal: false }));
  for (const rawLine of pySplitlines(text)) {
    const line = pyStrip(rawLine);
    if (!line) continue;
    const i = line.indexOf(":");
    if (i >= 0) out.set(pyStrip(line.slice(0, i)), pyStrip(line.slice(i + 1)));
    else out.set(line, "");
  }
  return out;
}

/** read_skill_name: frontmatter `name:` within the first 4000 chars, else `fallback`. */
export function readSkillNameFromBytes(buf: Uint8Array, fallback: string): string {
  const text = codePointSlice(universalNewlines(decodeUtf8Sig(buf, { fatal: false })), 4000);
  const lines = text.split("\n").map(pyStrip);
  const open = lines.indexOf("---");
  if (open < 0) return fallback;
  let block = lines.slice(open + 1);
  const close = block.indexOf("---");
  if (close >= 0) block = block.slice(0, close);
  for (const line of block) {
    if (!line.startsWith("name:")) continue;
    const v = pyStripChars(pyStrip(line.slice(line.indexOf(":") + 1)), "\"'");
    if (v) return v;
  }
  return fallback;
}

type Entry = { parts: string[]; abs: string; isFile: boolean; isDir: boolean };

/**
 * Every path under `dir` like Path.rglob("*"): symlinked directories are listed but not descended
 * into; is_file()/is_dir() follow symlinks. Sorted like sorted(Paths): by parts, code point order.
 */
async function rglobAll(dir: string): Promise<Entry[]> {
  const out: Entry[] = [];
  async function walk(abs: string, parts: string[]): Promise<void> {
    let names: string[];
    try {
      names = await readdir(abs);
    } catch {
      return;
    }
    for (const name of names) {
      const childAbs = path.join(abs, name);
      const childParts = [...parts, name];
      let isFile = false;
      let isDir = false;
      let isLink = false;
      try {
        const l = await lstat(childAbs);
        isLink = l.isSymbolicLink();
        const s = isLink ? await stat(childAbs) : l;
        isFile = s.isFile();
        isDir = s.isDirectory();
      } catch {
        // dangling symlink: neither file nor dir
      }
      out.push({ parts: childParts, abs: childAbs, isFile, isDir });
      if (isDir && !isLink) await walk(childAbs, childParts);
    }
  }
  await walk(dir, []);
  out.sort((a, b) => pyComparePartLists(a.parts, b.parts));
  return out;
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** _is_runtime_cache(path, skill_dir) for a path given by its parts relative to skill_dir. */
async function isRuntimeCache(e: Entry): Promise<boolean> {
  if (e.parts.slice(0, -1).some((p) => RUNTIME_CACHE_DIRS.has(p))) return true;
  const name = e.parts[e.parts.length - 1]!;
  if (RUNTIME_CACHE_DIRS.has(name) && e.isDir) return true;
  const ext = path.extname(name);
  if (ext !== ".pyc" && ext !== ".pyo") return false;
  try {
    return (await stat(e.abs.slice(0, -ext.length) + ".py")).isFile();
  } catch {
    return false;
  }
}

/** dir_hash(directory, include_runtime_cache=...): MD5 over relpath + bytes of every file, sorted. */
export async function dirHash(dir: string, opts: { includeRuntimeCache?: boolean } = {}): Promise<string> {
  const h = createHash("md5");
  for (const e of await rglobAll(dir)) {
    if (!e.isFile) continue;
    if (!opts.includeRuntimeCache && (await isRuntimeCache(e))) continue;
    let data: Buffer;
    try {
      data = await readFile(e.abs);
    } catch {
      // Hermes wraps the whole walk in suppress(OSError): an unreadable file ends the hash there.
      break;
    }
    h.update(Buffer.from(e.parts.join("/"), "utf8"));
    h.update(data);
  }
  return h.digest("hex");
}

/** _matches_origin_hash: pristine if the clean or the legacy (cache-including) hash matches. */
export async function matchesOriginHash(dir: string, originHash: string): Promise<boolean> {
  if (!originHash) return false;
  if ((await dirHash(dir)) === originHash) return true;
  return (await dirHash(dir, { includeRuntimeCache: true })) === originHash;
}

/** is_excluded_skill_path relative to the skills root (EXCLUDED_SKILL_DIRS parts + support-dir rule). */
async function isExcludedSkillMd(skillsRoot: string, relParts: string[]): Promise<boolean> {
  if (relParts.some((p) => EXCLUDED_SKILL_DIRS.has(p))) return true;
  for (let i = 0; i < relParts.length - 1; i++) {
    if (SKILL_SUPPORT_DIRS.has(relParts[i]!) && (await exists(path.join(skillsRoot, ...relParts.slice(0, i), "SKILL.md")))) {
      return true;
    }
  }
  return false;
}

export type SkillDirInfo = { name: string; pristine: boolean; inManifest: boolean };

export type SkillsClassification = {
  /** Skill directories (relative to the skills root, POSIX), keyed by dir. */
  skillDirs: Map<string, SkillDirInfo>;
  /** Files outside every skill dir, with whether they are byte-equal to the bundled source. */
  looseFiles: Map<string, { pristine: boolean }>;
};

/**
 * Classify the skills tree. `bundledSourceDir` is hermes-agent/skills (the origin of seeded
 * DESCRIPTION.md files). Read-only.
 */
export async function classifySkills(skillsRoot: string, bundledSourceDir: string): Promise<SkillsClassification> {
  let manifest = new Map<string, string>();
  try {
    manifest = parseBundledManifest(await readFile(path.join(skillsRoot, ".bundled_manifest")));
  } catch {
    // no manifest: nothing is bundled-pristine
  }
  const all = await rglobAll(skillsRoot);
  const skillDirs = new Map<string, SkillDirInfo>();
  for (const e of all) {
    if (!e.isFile || e.parts[e.parts.length - 1] !== "SKILL.md") continue;
    if (await isExcludedSkillMd(skillsRoot, e.parts)) continue;
    const dirParts = e.parts.slice(0, -1);
    if (dirParts.length === 0) continue; // a SKILL.md directly in skills/ is not a skill dir
    const rel = dirParts.join("/");
    const name = readSkillNameFromBytes(await readFile(e.abs), dirParts[dirParts.length - 1]!);
    const origin = manifest.get(name);
    const pristine = origin !== undefined && (await matchesOriginHash(path.join(skillsRoot, ...dirParts), origin));
    skillDirs.set(rel, { name, pristine, inManifest: origin !== undefined });
  }
  const looseFiles = new Map<string, { pristine: boolean }>();
  for (const e of all) {
    if (!e.isFile) continue;
    const rel = e.parts.join("/");
    if (ownerSkillDir(rel, skillDirs) !== null) continue;
    let pristine = false;
    try {
      const [mine, src] = await Promise.all([readFile(e.abs), readFile(path.join(bundledSourceDir, ...e.parts))]);
      pristine = mine.equals(src);
    } catch {
      pristine = false;
    }
    looseFiles.set(rel, { pristine });
  }
  return { skillDirs, looseFiles };
}

/** Deepest skill dir containing `relFile` (both relative to the skills root), or null. */
export function ownerSkillDir(relFile: string, skillDirs: ReadonlyMap<string, unknown>): string | null {
  const parts = relFile.split("/");
  for (let i = parts.length - 1; i > 0; i--) {
    const cand = parts.slice(0, i).join("/");
    if (skillDirs.has(cand)) return cand;
  }
  return null;
}
