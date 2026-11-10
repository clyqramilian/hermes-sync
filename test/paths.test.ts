import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { checkOnDisk, classifyPath, MAX_FILE_BYTES } from "../src/paths.js";

describe("classifyPath: rejected", () => {
  const cases: Array<[unknown, string]> = [
    ["../../.env", "dot segment"],
    ["auth.json", "not in allowlist"],
    [".env", "not in allowlist"],
    ["config.yaml", "not in allowlist"],
    ["state.db", "not in allowlist"],
    ["sessions/abc.json", "not in allowlist"],
    ["cron/jobs.json", "not in allowlist"],
    ["mcp-tokens/x", "not in allowlist"],
    ["logs/agent.log", "not in allowlist"],
    ["profiles/work/memories/MEMORY.md", "not in allowlist"],
    ["memories/../.env", "dot segment"],
    ["memories/./MEMORY.md", "dot segment"],
    ["memories/MEMORY.md.lock", "not in allowlist"],
    ["memories/USER.md.bak.1792590904", "not in allowlist"],
    ["memories/other.md", "not in allowlist"],
    ["memories/MEMORY.md/", "empty path segment"],
    ["skills/../auth.json", "dot segment"],
    ["skills/a/../../.env", "dot segment"],
    ["skills", "not in allowlist"],
    ["skills/", "empty path segment"],
    ["skills//x/SKILL.md", "empty path segment"],
    ["/etc/passwd", "absolute path"],
    ["/Users/x/.hermes/memories/MEMORY.md", "absolute path"],
    ["C:/x", "absolute path"],
    ["~/.hermes/.env", "home-relative path"],
    ["skills\\..\\auth.json", "backslash in path"],
    ["skills/a\u0000b", "control character in path"],
    ["skills/a\nb", "control character in path"],
    ["skills/.hub/lock.json", "hidden segment under skills/"],
    ["skills/.locks/abc.lock", "hidden segment under skills/"],
    ["skills/.usage.json", "hidden segment under skills/"],
    ["skills/.usage.json.lock", "hidden segment under skills/"],
    ["skills/.bundled_manifest", "hidden segment under skills/"],
    ["skills/.curator_state", "hidden segment under skills/"],
    ["skills/.curator_ledger.jsonl", "hidden segment under skills/"],
    ["skills/.archive/old/SKILL.md", "hidden segment under skills/"],
    ["skills/a/.git/config", "hidden segment under skills/"],
    ["skills/a/venv/bin/python", "excluded segment venv"],
    ["skills/a/node_modules/x/index.js", "excluded segment node_modules"],
    ["skills/a/__pycache__/m.cpython-313.pyc", "excluded segment __pycache__"],
    ["skills/a/scripts/m.pyc", "bytecode file"],
    ["skills/a/x.lock", "lock file"],
    ["skills/a/SKILL.md.bak.123", "backup file"],
    ["", "empty path"],
    [42, "not a string"],
    [null, "not a string"],
    ["skills/" + "a".repeat(2000), "path too long"],
  ];
  for (const [input, reason] of cases) {
    test(JSON.stringify(input).slice(0, 60), () => {
      assert.deepEqual(classifyPath(input), { kind: "rejected", reason });
    });
  }
});

describe("classifyPath: allowed", () => {
  test("memory files", () => {
    assert.deepEqual(classifyPath("memories/MEMORY.md"), { kind: "memory", rel: "memories/MEMORY.md" });
    assert.deepEqual(classifyPath("memories/USER.md"), { kind: "memory", rel: "memories/USER.md" });
  });
  for (const p of [
    "skills/devops/pelle-hermes-wiring/SKILL.md",
    "skills/media/DESCRIPTION.md",
    "skills/reverse-engineer-anything/scripts/run.sh",
    "skills/a/references/notes.v2.md",
    "skills/a/scripts/m.py",
    "skills/ünïcode/SKILL.md",
  ]) {
    test(p, () => assert.deepEqual(classifyPath(p), { kind: "skill", rel: p }));
  }
});

describe("checkOnDisk", () => {
  let home: string;
  before(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "hsync-paths-"));
    await mkdir(path.join(home, "skills", "a"), { recursive: true });
    await writeFile(path.join(home, "skills", "a", "SKILL.md"), "x");
    await writeFile(path.join(home, "skills", "a", "big.md"), Buffer.alloc(MAX_FILE_BYTES + 1));
    await writeFile(path.join(home, "skills", "a", "exact.md"), Buffer.alloc(MAX_FILE_BYTES));
    await writeFile(path.join(home, ".env"), "SECRET=1");
    await symlink(path.join(home, ".env"), path.join(home, "skills", "a", "leak.md"));
    await mkdir(path.join(home, "outside"));
    await writeFile(path.join(home, "outside", "SKILL.md"), "x");
    await symlink(path.join(home, "outside"), path.join(home, "skills", "linked"));
    await mkdir(path.join(home, "skills", "a", "dir.md"));
  });
  after(async () => rm(home, { recursive: true, force: true }));

  test("regular file is ok", async () => {
    const r = await checkOnDisk(home, "skills/a/SKILL.md");
    assert.equal(r.ok && r.exists, true);
  });
  test("missing file is ok for writes", async () => {
    assert.deepEqual(await checkOnDisk(home, "skills/new/SKILL.md"), {
      ok: true, exists: false, abs: path.join(home, "skills", "new", "SKILL.md"),
    });
  });
  test("symlinked leaf is rejected", async () => {
    assert.deepEqual(await checkOnDisk(home, "skills/a/leak.md"), { ok: false, reason: "symlink on path" });
  });
  test("symlinked directory on the path is rejected", async () => {
    assert.deepEqual(await checkOnDisk(home, "skills/linked/SKILL.md"), { ok: false, reason: "symlink on path" });
  });
  test("file over 1 MB is rejected, exactly 1 MB is ok", async () => {
    assert.deepEqual(await checkOnDisk(home, "skills/a/big.md"), { ok: false, reason: "file over 1 MB" });
    const r = await checkOnDisk(home, "skills/a/exact.md");
    assert.equal(r.ok, true);
  });
  test("directory where a file is expected is rejected", async () => {
    assert.deepEqual(await checkOnDisk(home, "skills/a/dir.md"), { ok: false, reason: "not a regular file" });
  });
  test("disallowed paths are rejected before touching disk", async () => {
    assert.deepEqual(await checkOnDisk(home, "../../.env"), { ok: false, reason: "dot segment" });
    assert.deepEqual(await checkOnDisk(home, "auth.json"), { ok: false, reason: "not in allowlist" });
    assert.deepEqual(await checkOnDisk(home, ".env"), { ok: false, reason: "not in allowlist" });
  });
  test("relative home is refused", async () => {
    assert.deepEqual(await checkOnDisk("rel/home", "skills/a/SKILL.md"), { ok: false, reason: "hermes home is not absolute" });
  });
});
