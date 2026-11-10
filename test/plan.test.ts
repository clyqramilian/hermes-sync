import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { category, planSkills, type BaseVer, type Ver } from "../src/client/plan.js";
import { computeScope, deriveSkillDirs, ownerOf } from "../src/client/scope.js";

const P = "skills/cat/s/SKILL.md";
const NOW = 1_000_000;
const v = (sha: string, opts: { exec?: boolean; mtime?: number } = {}): Ver => ({ sha256: sha, exec: opts.exec ?? false, mtime: opts.mtime ?? NOW - 60_000 });
const bv = (sha: string, exec = false): BaseVer => ({ sha256: sha, exec });

function plan(l: Ver | null, r: Ver | null, b: BaseVer | null | "first", extra: { inScope?: boolean; remoteDirs?: string[]; owner?: string | null } = {}) {
  const base = b === "first" ? null : new Map(b ? [[P, b]] : []);
  const acts = planSkills({
    local: new Map(l ? [[P, l]] : []),
    remote: new Map(r ? [[P, r]] : []),
    base,
    inScope: () => extra.inScope ?? true,
    owner: () => (extra.owner === undefined ? "skills/cat/s" : extra.owner),
    remoteDirs: new Set(extra.remoteDirs ?? ["skills/cat/s"]),
    now: NOW,
  });
  assert.ok(acts.length <= 1);
  const a = acts[0];
  if (!a) return "none";
  return `${a.kind}${"why" in a ? `:${a.why}` : ""}${a.kind === "pull" && a.parkLocal ? "+park-local" : ""}${a.kind === "push" && a.parkRemote ? "+park-remote" : ""}`;
}

describe("planner: every L/R/B combination (SPEC §6.1)", () => {
  // X is the base content; Y and Z are two different edits. "-" is absent.
  const X = "x".repeat(64), Y = "y".repeat(64), Z = "z".repeat(64);
  const rows: Array<[string, Ver | null, Ver | null, BaseVer | null, string]> = [
    // base present (X)
    ["L- R- B=X: gone everywhere", null, null, bv(X), "forget"],
    ["L- R=X B=X: deleted locally", null, v(X), bv(X), "delete-remote:deleted-locally"],
    ["L- R=Y B=X: deleted locally, modified on hub -> keep modified", null, v(Y), bv(X), "pull:kept-modified"],
    ["L=X R- B=X: deleted on hub (no tombstone needed)", v(X), null, bv(X), "delete-local:deleted-on-hub"],
    ["L=X R=X B=X: unchanged", v(X), v(X), bv(X), "none"],
    ["L=X R=Y B=X: changed on hub", v(X), v(Y), bv(X), "pull:changed-on-hub"],
    ["L=Y R- B=X: modified locally, deleted on hub -> keep modified", v(Y), null, bv(X), "push:kept-modified"],
    ["L=Y R=X B=X: changed locally", v(Y), v(X), bv(X), "push:changed-locally"],
    ["L=Y R=Y B=X: same edit both sides", v(Y), v(Y), bv(X), "adopt:identical"],
    ["L=Y R=Z B=X, local newer: conflict", v(Y, { mtime: NOW - 10_000 }), v(Z, { mtime: NOW - 20_000 }), bv(X), "push:conflict-local-newer+park-remote"],
    ["L=Y R=Z B=X, hub newer: conflict", v(Y, { mtime: NOW - 20_000 }), v(Z, { mtime: NOW - 10_000 }), bv(X), "pull:conflict-hub-newer+park-local"],
    ["L=Y R=Z B=X, same mtime: hub wins the tie", v(Y, { mtime: NOW - 10_000 }), v(Z, { mtime: NOW - 10_000 }), bv(X), "pull:conflict-hub-newer+park-local"],
    // base absent for this path (but the client has synced before)
    ["L- R=Y B-: new on hub", null, v(Y), null, "pull:changed-on-hub"],
    ["L=Y R- B-: new locally", v(Y), null, null, "push:changed-locally"],
    ["L=Y R=Y B-: same new file both sides", v(Y), v(Y), null, "adopt:identical"],
    ["L=Y R=Z B-: different new files: conflict", v(Y, { mtime: NOW - 10_000 }), v(Z, { mtime: NOW - 20_000 }), null, "push:conflict-local-newer+park-remote"],
    // exec bit is part of the version
    ["exec flipped locally", v(X, { exec: true }), v(X), bv(X), "push:changed-locally"],
    ["exec flipped on hub", v(X), v(X, { exec: true }), bv(X), "pull:changed-on-hub"],
    ["base stale but sides agree: adopt", v(Y), v(Y), bv(X, true), "adopt:identical"],
  ];
  for (const [name, l, r, b, want] of rows) test(name, () => assert.equal(plan(l, r, b), want));
});

describe("planner: first sync (SPEC §6.5)", () => {
  const X = "x".repeat(64), Y = "y".repeat(64);
  test("only on hub: copy down", () => assert.equal(plan(null, v(X), "first"), "pull:first-sync-copy-down"));
  test("identical: adopt", () => assert.equal(plan(v(X), v(X), "first"), "adopt:identical"));
  test("differ: hub wins regardless of mtime", () => {
    assert.equal(plan(v(Y, { mtime: NOW - 1000 * 1000 }), v(X, { mtime: 0 }), "first"), "pull:first-sync-hub-wins+park-local");
    assert.equal(plan(v(Y, { mtime: NOW - 5000 }), v(X, { mtime: NOW - 900_000 }), "first"), "pull:first-sync-hub-wins+park-local");
  });
  test("only local inside a skill dir the hub has: parked, not pushed", () => {
    assert.equal(plan(v(Y), null, "first"), "park-local:first-sync-hub-wins");
  });
  test("only local, dir unknown to the hub: copy up", () => {
    assert.equal(plan(v(Y), null, "first", { remoteDirs: [] }), "push:first-sync-copy-up");
    assert.equal(plan(v(Y), null, "first", { owner: null }), "push:first-sync-copy-up");
  });
});

describe("planner: guards", () => {
  const X = "x".repeat(64), Y = "y".repeat(64);
  test("file modified < 2 s ago is deferred", () => {
    assert.equal(plan(v(Y, { mtime: NOW - 500 }), v(X), bv(X)), "defer:busy");
  });
  test("busy guard does not block a no-op", () => {
    assert.equal(plan(v(X, { mtime: NOW - 500 }), v(X), bv(X)), "none");
  });
  test("out of scope: excluded, and a stale base entry is dropped", () => {
    assert.equal(plan(v(X), v(Y), bv(X), { inScope: false }), "excluded:bundled");
    assert.equal(plan(null, null, bv(X), { inScope: false }), "forget");
  });
  test("categories", () => {
    assert.equal(category({ kind: "pull", path: P, remote: v(X), local: null, why: "first-sync-copy-down", parkLocal: false }), "copy-down");
    assert.equal(category({ kind: "park-local", path: P, local: v(X), why: "first-sync-hub-wins" }), "hub-wins");
    assert.equal(category({ kind: "push", path: P, local: v(X), remote: v(Y), why: "conflict-local-newer", parkRemote: true }), "conflict");
  });
});

describe("scope (SPEC §3.4)", () => {
  test("skill dirs follow Hermes discovery: support dirs and root SKILL.md don't count", () => {
    const d = deriveSkillDirs([
      "skills/cat/a/SKILL.md",
      "skills/cat/a/references/x/SKILL.md",
      "skills/cat/a/inner/SKILL.md",
      "skills/scripts/b/SKILL.md",
      "skills/cat/a/x.md",
    ]);
    assert.deepEqual([...d].sort(), ["skills/cat/a", "skills/cat/a/inner", "skills/scripts/b"]);
    assert.equal(ownerOf("skills/cat/a/inner/z.md", d), "skills/cat/a/inner");
    assert.equal(ownerOf("skills/cat/a/references/x/SKILL.md", d), "skills/cat/a");
    assert.equal(ownerOf("skills/cat/DESCRIPTION.md", d), null);
  });

  test("a SKILL.md directly in skills/ is no skill dir, but makes skills/scripts/* a support path (as in Hermes)", () => {
    const d = deriveSkillDirs(["skills/SKILL.md", "skills/scripts/b/SKILL.md", "skills/cat/a/SKILL.md"]);
    assert.deepEqual([...d].sort(), ["skills/cat/a"]);
  });

  const side = (files: string[], pristineDirs: string[] = [], pristineLoose: string[] = []) => ({
    files: new Set(files), pristineDirs: new Set(pristineDirs), pristineLoose: new Set(pristineLoose),
  });
  const none = { dirs: new Set<string>(), loose: new Set<string>() };

  test("pristine on every side that has it: out; modified or user-created on either side: in", () => {
    const local = side(["skills/b/p/SKILL.md", "skills/b/m/SKILL.md", "skills/u/SKILL.md", "skills/b/DESCRIPTION.md"], ["skills/b/p", "skills/b/m"], ["skills/b/DESCRIPTION.md"]);
    const remote = side(["skills/b/p/SKILL.md", "skills/b/m/SKILL.md", "skills/b/opt/SKILL.md", "skills/b/DESCRIPTION.md"], ["skills/b/p", "skills/b/opt"], []);
    const s = computeScope(local, remote, none);
    assert.equal(s.inScope("skills/b/p/SKILL.md"), false, "pristine both sides");
    assert.equal(s.inScope("skills/b/opt/SKILL.md"), false, "official optional only on hub: per machine");
    assert.equal(s.inScope("skills/b/m/SKILL.md"), true, "modified on hub");
    assert.equal(s.inScope("skills/u/SKILL.md"), true, "user-created");
    assert.equal(s.inScope("skills/b/DESCRIPTION.md"), true, "loose file modified on hub");
    assert.deepEqual(s.scopeDirs, ["skills/b/m", "skills/u"]);
    assert.deepEqual(s.scopeLoose, ["skills/b/DESCRIPTION.md"]);
  });

  test("base membership is sticky: a dir reverted to pristine stays in scope", () => {
    const local = side(["skills/b/m/SKILL.md"], ["skills/b/m"]);
    const remote = side(["skills/b/m/SKILL.md"], ["skills/b/m"]);
    assert.equal(computeScope(local, remote, none).inScope("skills/b/m/SKILL.md"), false);
    assert.equal(computeScope(local, remote, { dirs: new Set(["skills/b/m"]), loose: new Set() }).inScope("skills/b/m/SKILL.md"), true);
  });
});
