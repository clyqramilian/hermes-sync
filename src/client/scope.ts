// Skill scope (SPEC §3.4): which skill dirs and loose files are synced at all.
// Skill dirs are derived from file lists with Hermes's discovery rule, so both sides are judged
// the same way and the hub needs to publish nothing beyond its file list and pristine sets.
import { SKILL_SUPPORT_DIRS } from "../skills/bundled.js";

/**
 * Skill dirs ("skills/...") among allowlisted paths: the parent of every SKILL.md, except a
 * SKILL.md directly in skills/ and one under a support dir (references/templates/assets/scripts)
 * of an enclosing skill (agent/skill_utils.py is_skill_support_path).
 */
export function deriveSkillDirs(paths: Iterable<string>): Set<string> {
  const mds = new Set<string>();
  for (const p of paths) if (p.startsWith("skills/") && p.endsWith("/SKILL.md")) mds.add(p);
  const out = new Set<string>();
  for (const md of mds) {
    const parts = md.split("/").slice(1); // relative to skills/
    if (parts.length < 2) continue;
    let support = false;
    for (let i = 0; i < parts.length - 1; i++) {
      if (SKILL_SUPPORT_DIRS.has(parts[i]!) && mds.has(["skills", ...parts.slice(0, i), "SKILL.md"].join("/"))) {
        support = true;
        break;
      }
    }
    if (!support) out.add(md.slice(0, -"/SKILL.md".length));
  }
  return out;
}

/** Deepest dir in `dirs` that contains `file` ("skills/..."), or null. */
export function ownerOf(file: string, dirs: ReadonlySet<string>): string | null {
  let cur = file;
  for (;;) {
    const i = cur.lastIndexOf("/");
    if (i <= "skills".length) return null;
    cur = cur.slice(0, i);
    if (dirs.has(cur)) return cur;
  }
}

export type SideScopeInfo = {
  /** All allowlisted skill paths on this side. */
  files: ReadonlySet<string>;
  /** Skill dirs that are pristine bundled copies on this side. */
  pristineDirs: ReadonlySet<string>;
  /** Loose files byte-equal to the bundled source on this side. */
  pristineLoose: ReadonlySet<string>;
};

export type Scope = {
  inScope(file: string): boolean;
  /** Owning skill dir of a file across both sides, or null for a loose file. */
  owner(file: string): string | null;
  /** In-scope skill dirs and loose files to remember in the base (sticky membership). */
  scopeDirs: string[];
  scopeLoose: string[];
  /** Skill dirs present on the hub (first sync: a local-only file inside one is hub-wins). */
  remoteDirs: ReadonlySet<string>;
};

/**
 * A skill dir is in scope if it is in the base, or exists on a side where it is not pristine.
 * A loose file likewise. Everything else is a per-device bundled copy and is never synced.
 */
export function computeScope(local: SideScopeInfo, remote: SideScopeInfo, base: { dirs: ReadonlySet<string>; loose: ReadonlySet<string> }): Scope {
  const localDirs = deriveSkillDirs(local.files);
  const remoteDirs = deriveSkillDirs(remote.files);
  const allDirs = new Set([...localDirs, ...remoteDirs, ...base.dirs]);

  const dirIn = new Map<string, boolean>();
  for (const d of allDirs) {
    dirIn.set(
      d,
      base.dirs.has(d) || (localDirs.has(d) && !local.pristineDirs.has(d)) || (remoteDirs.has(d) && !remote.pristineDirs.has(d)),
    );
  }
  const owner = (f: string) => ownerOf(f, allDirs);
  const looseIn = (f: string) =>
    base.loose.has(f) || (local.files.has(f) && !local.pristineLoose.has(f)) || (remote.files.has(f) && !remote.pristineLoose.has(f));

  const scopeDirs = [...allDirs].filter((d) => dirIn.get(d) && (localDirs.has(d) || remoteDirs.has(d))).sort();
  const scopeLoose = [...new Set([...local.files, ...remote.files])].filter((f) => owner(f) === null && looseIn(f)).sort();

  return {
    inScope: (f) => {
      const o = owner(f);
      return o === null ? looseIn(f) : dirIn.get(o) === true;
    },
    owner,
    scopeDirs,
    scopeLoose,
    remoteDirs,
  };
}
