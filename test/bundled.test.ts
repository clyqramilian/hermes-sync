import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  classifySkills, dirHash, ownerSkillDir, parseBundledManifest, readSkillNameFromBytes,
} from "../src/skills/bundled.js";
import { findHermes, HERMES_SKIP, runHermesPy } from "./hermes-runtime.js";

const enc = (s: string) => Buffer.from(s, "utf8");

const SKILL_MD: Record<string, Buffer> = {
  plain: enc("---\nname: plain-skill\ndescription: x\n---\nbody"),
  quoted: enc("---\nname: \"quoted-name\"\n---\n"),
  singleQuoted: enc("---\nname: 'sq'\n---\n"),
  indented: enc("---\n   name:   spaced   \n---\n"),
  emptyThenReal: enc("---\nname:\nname: second\n---\n"),
  noFrontmatter: enc("# Title\nname: not-frontmatter\n"),
  unclosed: enc("---\nname: unclosed\nbody without close"),
  afterClose: enc("---\ndescription: x\n---\nname: after-close\n"),
  bom: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), enc("---\nname: bom-name\n---\n")]),
  crlf: enc("---\r\nname: crlf-name\r\n---\r\n"),
  late: enc("---\n" + "x: y\n".repeat(1000) + "name: too-late\n---\n"),
  astralPad: enc("---\n" + "😀".repeat(3985) + "\nname: near-limit\n---\n"),
  colonInValue: enc("---\nname: a:b\n---\n"),
  invalidUtf8: Buffer.concat([enc("---\nname: bad"), Buffer.from([0xff]), enc("\n---\n")]),
  textBeforeFence: enc("intro\n---\nname: after-intro\n---\n"),
};

const MANIFEST = Buffer.concat([
  Buffer.from([0xef, 0xbb, 0xbf]),
  enc("alpha:0123456789abcdef0123456789abcdef\r\n  beta : ffff \n\nv1-name\ngamma:a:b\n delta:dd\n"),
]);

/** A skills tree with every naming and caching edge case dir_hash has to get right. */
async function buildTree(root: string): Promise<string[]> {
  const files: Record<string, Buffer | string> = {
    "cat/a/SKILL.md": SKILL_MD.plain!,
    "cat/a/references/x.md": "ref",
    "cat/a/scripts/run.py": "print(1)",
    "cat/a/scripts/run.pyc": "bytecode-with-source",
    "cat/a/scripts/orphan.pyc": "bytecode-without-source",
    "cat/a/__pycache__/m.cpython-313.pyc": "cache",
    "cat/a/sub/.pytest_cache/v": "cache",
    "cat/a/.hidden": "hidden files count",
    "cat/a-b/SKILL.md": SKILL_MD.quoted!,
    "cat/a-b/z.md": "z",
    "cat/a.b/SKILL.md": SKILL_MD.noFrontmatter!,
    "cat/A/SKILL.md": SKILL_MD.indented!,
    "cat/ünï/SKILL.md": SKILL_MD.bom!,
    "cat/ünï/é.md": "accent",
    "cat/emoji😀/SKILL.md": SKILL_MD.crlf!,
    "cat/emoji😀/ｆｕｌｌ.md": "fullwidth",
    "cat/emoji😀/�.md": "high BMP: sorts before astral in Python, after it in UTF-16",
    "cat/emoji😀/😀.md": "astral",
    "cat/nested/SKILL.md": SKILL_MD.late!,
    "cat/nested/inner/SKILL.md": SKILL_MD.emptyThenReal!,
    "cat/nested/references/fake/SKILL.md": SKILL_MD.unclosed!,
    "cat/DESCRIPTION.md": "category",
    "top-level/SKILL.md": SKILL_MD.afterClose!,
    "venv/lib/SKILL.md": SKILL_MD.plain!,
    ".hub/x/SKILL.md": SKILL_MD.plain!,
  };
  for (const [rel, data] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), data);
  }
  await mkdir(path.join(root, "cat", "a", "empty-dir"), { recursive: true });
  await symlink(path.join(root, "cat", "a-b"), path.join(root, "cat", "a", "linked-dir"));
  await symlink(path.join(root, "cat", "a", "references", "x.md"), path.join(root, "cat", "a", "linked-file.md"));
  return ["cat/a", "cat/a-b", "cat/a.b", "cat/A", "cat/ünï", "cat/emoji😀", "cat/nested", "cat/nested/inner", "top-level", "cat"];
}

describe("bundled-skill helpers (pure)", () => {
  test("manifest parsing: BOM, CRLF, spaces, v1 names, extra colons, unicode line breaks", () => {
    assert.deepEqual(
      [...parseBundledManifest(MANIFEST)],
      [["alpha", "0123456789abcdef0123456789abcdef"], ["beta", "ffff"], ["v1-name", ""], ["gamma", "a:b"], ["delta", "dd"]],
    );
  });
  test("skill name parsing", () => {
    assert.equal(readSkillNameFromBytes(SKILL_MD.plain!, "fb"), "plain-skill");
    assert.equal(readSkillNameFromBytes(SKILL_MD.quoted!, "fb"), "quoted-name");
    assert.equal(readSkillNameFromBytes(SKILL_MD.noFrontmatter!, "fb"), "fb");
    assert.equal(readSkillNameFromBytes(SKILL_MD.late!, "fb"), "fb");
    assert.equal(readSkillNameFromBytes(SKILL_MD.emptyThenReal!, "fb"), "second");
    assert.equal(readSkillNameFromBytes(SKILL_MD.unclosed!, "fb"), "unclosed");
  });
  test("owner is the deepest skill dir", () => {
    const dirs = new Map([["cat/nested", 1], ["cat/nested/inner", 1]]);
    assert.equal(ownerSkillDir("cat/nested/inner/SKILL.md", dirs), "cat/nested/inner");
    assert.equal(ownerSkillDir("cat/nested/references/x.md", dirs), "cat/nested");
    assert.equal(ownerSkillDir("cat/DESCRIPTION.md", dirs), null);
  });
});

describe("parity with Hermes's own Python (dir_hash, read_skill_name, _read_manifest)", () => {
  const rt = findHermes();
  const skip = rt ? false : HERMES_SKIP;
  let root: string;
  let dirs: string[];
  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "hsync-bundled-"));
    dirs = await buildTree(path.join(root, "skills"));
    for (const [k, v] of Object.entries(SKILL_MD)) await writeFile(path.join(root, `name-${k}.md`), v);
    await writeFile(path.join(root, "manifest"), MANIFEST);
  });
  after(async () => rm(root, { recursive: true, force: true }));

  test("dir_hash, both variants, on edge-case fixtures", { skip }, async () => {
    const py = await runHermesPy<Record<string, [string, string]>>(rt!, `
from pathlib import Path
from tools.skills_sync import dir_hash
root = Path(sys.argv[1])
say({d: [dir_hash(root / d), dir_hash(root / d, include_runtime_cache=True)] for d in sys.argv[2:]})
`, [path.join(root, "skills"), ...dirs]);
    for (const d of dirs) {
      const abs = path.join(root, "skills", d);
      assert.deepEqual([await dirHash(abs), await dirHash(abs, { includeRuntimeCache: true })], py[0]![d], d);
    }
  });

  test("read_skill_name on edge-case fixtures", { skip }, async () => {
    const keys = Object.keys(SKILL_MD);
    const py = await runHermesPy<Record<string, string>>(rt!, `
from pathlib import Path
from tools.skill_usage import read_skill_name
root = Path(sys.argv[1])
say({k: read_skill_name(root / ("name-" + k + ".md"), "FALLBACK") for k in sys.argv[2:]})
`, [root, ...keys]);
    for (const k of keys) assert.equal(readSkillNameFromBytes(SKILL_MD[k]!, "FALLBACK"), py[0]![k], k);
  });

  test("_read_manifest", { skip }, async () => {
    const py = await runHermesPy<Array<[string, string]>>(rt!, `
from pathlib import Path
import tools.skills_sync as ss
ss._manifest_file = lambda: Path(sys.argv[1])
say(list(ss._read_manifest().items()))
`, [path.join(root, "manifest")]);
    assert.deepEqual([...parseBundledManifest(MANIFEST)], py[0]);
  });

  test("skill discovery matches Hermes's _iter_skill_mds", { skip }, async () => {
    const py = await runHermesPy<string[]>(rt!, `
from pathlib import Path
import tools.skills_sync as ss
root = Path(sys.argv[1])
say(sorted(md.parent.relative_to(root).as_posix() for md in ss._iter_skill_mds(root) if md.parent != root))
`, [path.join(root, "skills")]);
    const ts = await classifySkills(path.join(root, "skills"), path.join(root, "no-bundled-source"));
    assert.deepEqual([...ts.skillDirs.keys()].sort(), [...py[0]!].sort());
  });

  test("real ~/.hermes/skills: every skill dir hashes identically (read-only)", { skip: skip || !existsSync(path.join(os.homedir(), ".hermes", "skills")) }, async () => {
    const skillsRoot = path.join(os.homedir(), ".hermes", "skills");
    const cls = await classifySkills(skillsRoot, path.join(os.homedir(), ".hermes", "hermes-agent", "skills"));
    const ds = [...cls.skillDirs.keys()];
    const py = await runHermesPy<Record<string, string>>(rt!, `
from pathlib import Path
from tools.skills_sync import dir_hash
root = Path(sys.argv[1])
say({d: dir_hash(root / d) for d in sys.argv[2:]})
`, [skillsRoot, ...ds]);
    for (const d of ds) assert.equal(await dirHash(path.join(skillsRoot, d)), py[0]![d], d);
    assert.ok(ds.length > 0);
  });
});

describe("classifySkills", () => {
  let root: string;
  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "hsync-classify-"));
    const sk = path.join(root, "skills");
    const src = path.join(root, "bundled");
    for (const base of [sk, src]) {
      await mkdir(path.join(base, "cat", "pristine"), { recursive: true });
      await writeFile(path.join(base, "cat", "pristine", "SKILL.md"), SKILL_MD.plain!);
      await writeFile(path.join(base, "cat", "DESCRIPTION.md"), "same");
      await mkdir(path.join(base, "other"), { recursive: true });
      await writeFile(path.join(base, "other", "DESCRIPTION.md"), base === sk ? "edited" : "orig");
    }
    await mkdir(path.join(sk, "cat", "modified"), { recursive: true });
    await writeFile(path.join(sk, "cat", "modified", "SKILL.md"), SKILL_MD.quoted!);
    await mkdir(path.join(sk, "cat", "mine"), { recursive: true });
    await writeFile(path.join(sk, "cat", "mine", "SKILL.md"), "---\nname: mine\n---\n");
    const pristineHash = await dirHash(path.join(sk, "cat", "pristine"));
    await writeFile(path.join(sk, ".bundled_manifest"), `plain-skill:${pristineHash}\nquoted-name:00000000000000000000000000000000\n`);
  });
  after(async () => rm(root, { recursive: true, force: true }));

  test("pristine, modified, user-created and loose files", async () => {
    const c = await classifySkills(path.join(root, "skills"), path.join(root, "bundled"));
    assert.deepEqual(Object.fromEntries(c.skillDirs), {
      "cat/pristine": { name: "plain-skill", pristine: true, inManifest: true },
      "cat/modified": { name: "quoted-name", pristine: false, inManifest: true },
      "cat/mine": { name: "mine", pristine: false, inManifest: false },
    });
    assert.deepEqual(Object.fromEntries(c.looseFiles), {
      ".bundled_manifest": { pristine: false },
      "cat/DESCRIPTION.md": { pristine: true },
      "other/DESCRIPTION.md": { pristine: false },
    });
  });
});
