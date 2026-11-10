// Scan the synced set under a Hermes home (SPEC §3, §4.2 manifest). Used by the hub for
// GET /manifest and later by the client for its local side. Hashes are cached by stat signature.
import type { Stats } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { classifyPath, MAX_FILE_BYTES, MEMORY_FILES } from "./paths.js";
import { classifySkills } from "./skills/bundled.js";
import { isExec, sha256 } from "./fsutil.js";

export type FileEntry = { sha256: string; mtime: number; size: number; exec: boolean };

export type ScanResult = {
  files: Record<string, FileEntry>;
  /** Skill dirs (relative to the Hermes home, "skills/...") that are pristine bundled copies here. */
  bundledPristine: string[];
  /** Files outside every skill dir that are byte-equal to the bundled source here ("skills/..."). */
  bundledPristineLoose: string[];
  /** Allowlisted-looking paths that were refused (symlink, too big, unreadable). */
  skipped: Array<{ path: string; reason: string }>;
  /** Files under skills/ outside the allowlist (dot paths, venv, caches, locks): never synced. */
  excludedCount: number;
};

type CacheEntry = { sig: string; sha: string };

export class HomeScanner {
  private hashCache = new Map<string, CacheEntry>();
  private bundled: { sig: string; pristine: string[]; loose: string[] } | null = null;

  constructor(private readonly hermesHome: string, private readonly bundledSkillsDir: string) {}

  async scan(): Promise<ScanResult> {
    const files: Record<string, FileEntry> = {};
    const skipped: ScanResult["skipped"] = [];
    const seen = new Set<string>();
    const sigParts: string[] = [];
    let excludedCount = 0;
    const countFiles = async (abs: string): Promise<number> => {
      let n = 0;
      for (const e of await readdir(abs, { withFileTypes: true }).catch(() => [])) {
        if (e.isDirectory()) n += await countFiles(path.join(abs, e.name));
        else n++;
      }
      return n;
    };

    const consider = async (rel: string, st: Stats) => {
      if (classifyPath(rel).kind === "rejected") return;
      if (st.isSymbolicLink()) return void skipped.push({ path: rel, reason: "symlink" });
      if (!st.isFile()) return;
      if (st.size > MAX_FILE_BYTES) return void skipped.push({ path: rel, reason: "file over 1 MB" });
      const sig = `${st.size}:${st.mtimeMs}:${st.ino}:${st.ctimeMs}`;
      let sha = this.hashCache.get(rel)?.sig === sig ? this.hashCache.get(rel)!.sha : null;
      if (sha === null) {
        try {
          sha = sha256(await readFile(path.join(this.hermesHome, ...rel.split("/"))));
        } catch {
          return void skipped.push({ path: rel, reason: "unreadable" });
        }
        this.hashCache.set(rel, { sig, sha });
      }
      seen.add(rel);
      files[rel] = { sha256: sha, mtime: st.mtimeMs, size: st.size, exec: isExec(st.mode) };
      if (rel.startsWith("skills/")) sigParts.push(`${rel}|${sig}`);
    };

    for (const rel of MEMORY_FILES) {
      try {
        await consider(rel, await lstat(path.join(this.hermesHome, ...rel.split("/"))));
      } catch {
        // absent
      }
    }

    const skillsRoot = path.join(this.hermesHome, "skills");
    const walk = async (abs: string, rel: string): Promise<void> => {
      let names: string[];
      try {
        names = await readdir(abs);
      } catch {
        return;
      }
      for (const name of names.sort()) {
        const childRel = `${rel}/${name}`;
        const childAbs = path.join(abs, name);
        let st: Stats;
        try {
          st = await lstat(childAbs);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          // Directory segments are judged by the same allowlist rule as files under them.
          if (classifyPath(`${childRel}/x`).kind === "rejected") {
            excludedCount += await countFiles(childAbs);
            continue;
          }
          await walk(childAbs, childRel);
        } else if (classifyPath(childRel).kind === "rejected") {
          excludedCount++;
        } else {
          await consider(childRel, st);
        }
      }
    };
    await walk(skillsRoot, "skills");

    for (const k of this.hashCache.keys()) if (!seen.has(k)) this.hashCache.delete(k);

    // The bundled manifest is outside the synced set but drives classification, so it joins the signature.
    try {
      const m = await lstat(path.join(skillsRoot, ".bundled_manifest"));
      sigParts.push(`manifest|${m.size}:${m.mtimeMs}`);
    } catch {
      sigParts.push("manifest|none");
    }
    const sig = sigParts.join("\n");
    if (this.bundled?.sig !== sig) {
      const cls = await classifySkills(skillsRoot, this.bundledSkillsDir);
      const pristine = [...cls.skillDirs].filter(([, v]) => v.pristine).map(([d]) => `skills/${d}`);
      const loose = [...cls.looseFiles].filter(([, v]) => v.pristine).map(([f]) => `skills/${f}`);
      this.bundled = { sig, pristine: pristine.sort(), loose: loose.sort() };
    }
    return { files, bundledPristine: this.bundled.pristine, bundledPristineLoose: this.bundled.loose, skipped, excludedCount };
  }
}
