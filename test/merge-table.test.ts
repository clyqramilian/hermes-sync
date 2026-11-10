// Milestone 7: the SPEC §6 decision table, exhaustively.
//
// Every combination of local L, remote R and base B over {absent, 1, 2, 3} (64 triples), with
// both mtime orders, is run through the planner. Each triple is reduced to its equivalence class
// (rename versions in order of first appearance B, L, R) and checked against the hand-written
// table below, which is the spec's rules written out case by case. A coverage assertion makes
// sure every class in the table was hit, so the table cannot silently miss a case.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { planSkills, type BaseVer, type Ver } from "../src/client/plan.js";

const P = "skills/s/SKILL.md";
const NOW = 10_000_000;
type V = "-" | "1" | "2" | "3";

/** Canonical class: versions renamed X, Y, Z by first appearance in the order B, L, R. */
function classOf(b: V, l: V, r: V): string {
  const names = new Map<string, string>();
  const n = (v: V) => (v === "-" ? "-" : names.get(v) ?? (names.set(v, "XYZ"[names.size]!), names.get(v)!));
  const cb = n(b);
  const cl = n(l);
  const cr = n(r);
  return `B=${cb} L=${cl} R=${cr}`;
}

// The spec, case by case. "newer" decides only real conflicts (both present, all three differ).
const NORMAL: Record<string, { localNewer: string; hubNewer: string } | string> = {
  // base absent for this path (client has synced before; this path is new)
  "B=- L=- R=-": "none",
  "B=- L=- R=X": "pull:changed-on-hub", // new on the hub
  "B=- L=X R=-": "push:changed-locally", // new here
  "B=- L=X R=X": "adopt:identical", // same new file on both sides
  "B=- L=X R=Y": { localNewer: "push:conflict-local-newer+park-remote", hubNewer: "pull:conflict-hub-newer+park-local" },
  // base present (X)
  "B=X L=- R=-": "forget", // gone everywhere
  "B=X L=- R=X": "delete-remote:deleted-locally", // deleted here, unchanged there -> delete there
  "B=X L=- R=Y": "pull:kept-modified", // deleted here, modified there -> keep the modified file
  "B=X L=X R=-": "delete-local:deleted-on-hub", // deleted there, unchanged here (tombstone-free rule)
  "B=X L=X R=X": "none",
  "B=X L=X R=Y": "pull:changed-on-hub", // L == B, R != B: take remote
  "B=X L=Y R=-": "push:kept-modified", // modified here, deleted there -> keep the modified file
  "B=X L=Y R=X": "push:changed-locally", // R == B, L != B: push local
  "B=X L=Y R=Y": "adopt:identical", // L == R
  "B=X L=Y R=Z": { localNewer: "push:conflict-local-newer+park-remote", hubNewer: "pull:conflict-hub-newer+park-local" },
};

// First sync (no base at all): never by mtime.
const FIRST: Record<string, string> = {
  "B=- L=- R=-": "none",
  "B=- L=- R=X": "pull:first-sync-copy-down",
  "B=- L=X R=-": "park-local:first-sync-hub-wins", // in a skill dir the hub has (see below for copy-up)
  "B=- L=X R=X": "adopt:identical",
  "B=- L=X R=Y": "pull:first-sync-hub-wins+park-local",
};

const ver = (v: V, mtime: number): Ver | null => (v === "-" ? null : { sha256: v.repeat(64), exec: false, mtime });
const bver = (v: V): BaseVer | null => (v === "-" ? null : { sha256: v.repeat(64), exec: false });

function run(l: Ver | null, r: Ver | null, b: BaseVer | null, first: boolean, remoteDirs = ["skills/s"]): string {
  const acts = planSkills({
    local: new Map(l ? [[P, l]] : []), remote: new Map(r ? [[P, r]] : []),
    base: first ? null : new Map(b ? [[P, b]] : []),
    inScope: () => true, owner: () => "skills/s", remoteDirs: new Set(remoteDirs), now: NOW,
  });
  assert.ok(acts.length <= 1, "one action per path");
  const a = acts[0];
  if (!a) return "none";
  const park = a.kind === "pull" && a.parkLocal ? "+park-local" : a.kind === "push" && a.parkRemote ? "+park-remote" : "";
  return `${a.kind}${"why" in a ? `:${a.why}` : ""}${park}`;
}

const VALUES: V[] = ["-", "1", "2", "3"];

describe("SPEC §6 decision table: all 64 L/R/B triples x both mtime orders", () => {
  const hit = new Set<string>();
  for (const b of VALUES) {
    for (const l of VALUES) {
      for (const r of VALUES) {
        const cls = classOf(b, l, r);
        for (const order of ["localNewer", "hubNewer"] as const) {
          test(`B=${b} L=${l} R=${r} (${order}) -> ${cls}`, () => {
            const want = NORMAL[cls];
            assert.ok(want !== undefined, `class ${cls} missing from the table`);
            const expected = typeof want === "string" ? want : want[order];
            const [lm, rm] = order === "localNewer" ? [NOW - 10_000, NOW - 20_000] : [NOW - 20_000, NOW - 10_000];
            assert.equal(run(ver(l, lm), ver(r, rm), bver(b), false), expected);
            hit.add(cls);
          });
        }
      }
    }
  }
  test("every row of the table was exercised", () => {
    assert.deepEqual([...hit].sort(), Object.keys(NORMAL).sort());
  });
});

describe("SPEC §6.5 first-sync table: all L/R combinations, mtimes never matter", () => {
  const hit = new Set<string>();
  for (const l of VALUES) {
    for (const r of VALUES) {
      const cls = classOf("-", l, r);
      for (const [lm, rm] of [[NOW - 10_000, NOW - 900_000], [NOW - 900_000, NOW - 10_000]] as const) {
        test(`first sync L=${l} R=${r} (local ${lm > rm ? "newer" : "older"}) -> ${cls}`, () => {
          assert.equal(run(ver(l, lm), ver(r, rm), null, true), FIRST[cls]);
          hit.add(cls);
        });
      }
    }
  }
  test("only-local file outside any dir the hub has is copied up instead", () => {
    assert.equal(run(ver("1", NOW - 10_000), null, null, true, []), "push:first-sync-copy-up");
  });
  test("every row of the first-sync table was exercised", () => {
    assert.deepEqual([...hit].sort(), Object.keys(FIRST).sort());
  });
});

describe("exec bit is part of the version in every rule", () => {
  // Same table, with the content fixed and only the exec bit differing.
  const v = (exec: boolean | null, mtime = NOW - 10_000): Ver | null => (exec === null ? null : { sha256: "c".repeat(64), exec, mtime });
  const b = (exec: boolean | null): BaseVer | null => (exec === null ? null : { sha256: "c".repeat(64), exec });
  test("flipped here -> push; flipped there -> pull; both to the same -> adopt", () => {
    assert.equal(run(v(true), v(false), b(false), false), "push:changed-locally");
    assert.equal(run(v(false), v(true), b(false), false), "pull:changed-on-hub");
    assert.equal(run(v(true), v(true), b(false), false), "adopt:identical");
  });
});
