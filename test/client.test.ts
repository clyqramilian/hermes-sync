import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { loadBase } from "../src/client/base.js";
import { FirstSyncRequired, runCycle, type CycleResult } from "../src/client/cycle.js";
import { HubClient, HubUnreachableError } from "../src/client/hub.js";
import { resolveSettings, SCHEMA_VERSION, type Settings } from "../src/config.js";
import { sha256 } from "../src/fsutil.js";
import { createHubServer } from "../src/hub/server.js";
import { fileLogger, nullLogger } from "../src/log.js";
import { dirHash } from "../src/skills/bundled.js";

const TOKEN = "k".repeat(43);
const ME = { loginName: "o@example.com", nodeName: "mac.ts.net", hostName: "mac" };

async function put(root: string, rel: string, data: string, mode = 0o644, ageMs = 60_000): Promise<void> {
  const p = path.join(root, ...rel.split("/"));
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, data, { mode });
  await chmod(p, mode);
  const t = new Date(Date.now() - ageMs);
  await utimes(p, t, t);
}

/** Bundled source shared by both homes (stands in for hermes-agent/skills). */
async function bundledSource(root: string): Promise<void> {
  await put(root, "cat/pristine/SKILL.md", "---\nname: pristine\n---\nv1");
  await put(root, "cat/modified/SKILL.md", "---\nname: modified\n---\nv1");
  await put(root, "cat/modified/references/new-upstream.md", "added upstream");
  await put(root, "cat/optional/SKILL.md", "---\nname: optional\n---\no");
  await put(root, "cat/DESCRIPTION.md", "category");
}

async function seedHome(home: string, src: string, which: "hub" | "mac"): Promise<void> {
  const copy = async (rel: string) => put(home, `skills/${rel}`, await readFile(path.join(src, rel), "utf8"));
  await copy("cat/pristine/SKILL.md");
  await copy("cat/DESCRIPTION.md");
  await copy("cat/modified/SKILL.md");
  await mkdir(path.join(home, "memories"), { recursive: true });
  const manifest: string[] = [];
  manifest.push(`pristine:${await dirHash(path.join(src, "cat/pristine"))}`);
  if (which === "hub") {
    // pelle: an older copy of a bundled skill, edited locally (frozen by Hermes), plus user skills.
    await put(home, "skills/cat/modified/SKILL.md", "---\nname: modified\n---\nv1 + pelle edits");
    manifest.push(`modified:${await dirHash(path.join(src, "cat/modified"))}`);
    await copy("cat/optional/SKILL.md");
    manifest.push(`optional:${await dirHash(path.join(src, "cat/optional"))}`);
    await put(home, "skills/personal/ctx/SKILL.md", "---\nname: ctx\n---\nmine");
    await put(home, "skills/personal/ctx/scripts/run.sh", "#!/bin/sh\n", 0o755);
    await put(home, "skills/.usage.json", "{}");
    await put(home, "skills/.locks/a.lock", "");
  } else {
    // Mac: the current pristine bundled copy (one file pelle lacks) and a Mac-only user skill.
    await copy("cat/modified/references/new-upstream.md");
    manifest.push(`modified:${await dirHash(path.join(src, "cat/modified"))}`);
    await put(home, "skills/mac-only/SKILL.md", "---\nname: mac-only\n---\nm");
  }
  await put(home, "skills/.bundled_manifest", manifest.join("\n") + "\n");
}

type World = { root: string; hubHome: string; macHome: string; hub: http.Server; hubUrl: string; s: Settings; hubSettings: Settings };

async function makeWorld(): Promise<World> {
  const root = await mkdtemp(path.join(os.tmpdir(), "hsync-client-"));
  const src = path.join(root, "bundled");
  await bundledSource(src);
  const hubHome = path.join(root, "pelle-hermes");
  const macHome = path.join(root, "mac-hermes");
  await seedHome(hubHome, src, "hub");
  await seedHome(macHome, src, "mac");
  const hubSettings = resolveSettings(
    { schemaVersion: SCHEMA_VERSION, role: "hub", hermesHome: hubHome, allowedTailnetLogin: ME.loginName, host: "pelle", bundledSkillsDir: src },
    path.join(root, "hub-state"),
  );
  const hub = createHubServer({
    settings: hubSettings, token: TOKEN, logger: nullLogger, busyWindowMs: 0,
    whois: { lookup: async () => ME }, allowRemote: () => true,
  });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
  const hubUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
  const stateDir = path.join(root, "mac-state");
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, "token"), TOKEN + "\n", { mode: 0o600 });
  const s = resolveSettings(
    { schemaVersion: SCHEMA_VERSION, role: "client", hermesHome: macHome, hubUrl, host: "mac", bundledSkillsDir: src },
    stateDir,
  );
  return { root, hubHome, macHome, hub, hubUrl, s, hubSettings };
}

const cycle = (w: World, o: { dryRun?: boolean; firstSync?: boolean; busyWindowMs?: number } = {}) => {
  const lines: string[] = [];
  return runCycle(w.s, {
    ...o, busyWindowMs: o.busyWindowMs ?? 0, hub: new HubClient(w.hubUrl, TOKEN), logger: fileLogger(w.s.logPath),
    print: (l) => lines.push(l),
  }).then((r) => ({ ...r, lines }));
};
const rd = (home: string, rel: string) => readFile(path.join(home, ...rel.split("/")), "utf8");
const has = (home: string, rel: string) => existsSync(path.join(home, ...rel.split("/")));
async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string, rel: string) {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory()) await walk(path.join(d, e.name), `${rel}${e.name}/`);
      else out.push(`${rel}${e.name}`);
    }
  }
  await walk(dir, "");
  return out.sort();
}

describe("client first sync", () => {
  let w: World;
  before(async () => (w = await makeWorld()));
  after(async () => {
    w.hub.close();
    await rm(w.root, { recursive: true, force: true });
  });

  test("refuses to sync without a reviewed dry-run", async () => {
    await assert.rejects(cycle(w), FirstSyncRequired);
    await assert.rejects(cycle(w, { firstSync: true }), /run "hsync once --dry-run" first/);
    assert.equal(await loadBase(w.s.baseDir), null);
  });

  let dry: CycleResult & { lines: string[] };
  test("dry-run: counts by category, writes nothing to the Hermes home", async () => {
    const before = await listFiles(w.macHome);
    dry = await cycle(w, { dryRun: true });
    assert.deepEqual(await listFiles(w.macHome), before);
    // copy-down: ctx/SKILL.md, ctx/scripts/run.sh. hub-wins: modified/SKILL.md (differs) and
    // modified/references/new-upstream.md (Mac-only inside a dir the hub has). copy-up: mac-only.
    // excluded-bundled: pristine (both sides), optional (hub only), DESCRIPTION.md (pristine both).
    assert.deepEqual(dry.counts, { "copy-down": 2, "copy-up": 1, "hub-wins": 2, "excluded-bundled": 3 });
    assert.equal(dry.excluded.hubDot, 3, ".usage.json, .locks/a.lock, .bundled_manifest");
    assert.match(dry.lines.at(-2)!, /^counts: copy-down=2 copy-up=1 identical=0 hub-wins=2 defer=0 excluded-bundled=3 excluded-dot\(local\)=1 excluded-dot\(hub\)=3$/);
    assert.equal(dry.lines[0], `FIRST SYNC plan: hub pelle (${w.hubUrl}), hermes home ${w.macHome}`);
    assert.ok(dry.lines.includes("  hub wins (this machine's version goes to conflicts/, as info): 2"));
    assert.equal(dry.report!.skills.filter((x) => x.category === "copy-down").length, 2);
  });

  test("a plan that changed since the dry-run is refused", async () => {
    await put(w.hubHome, "skills/personal/ctx/notes.md", "appeared after the dry-run");
    await assert.rejects(cycle(w, { firstSync: true }), /plan changed since the last dry-run/);
    await rm(path.join(w.hubHome, "skills/personal/ctx/notes.md"));
  });

  test("--first-sync applies exactly the reviewed plan: hub wins, Mac versions parked", async () => {
    const r = await cycle(w, { firstSync: true });
    assert.equal(r.baseSaved, true);
    assert.equal(r.changes, 5);
    assert.equal(await rd(w.macHome, "skills/personal/ctx/SKILL.md"), "---\nname: ctx\n---\nmine");
    assert.equal((await stat(path.join(w.macHome, "skills/personal/ctx/scripts/run.sh"))).mode & 0o777, 0o755);
    assert.equal(await rd(w.macHome, "skills/cat/modified/SKILL.md"), "---\nname: modified\n---\nv1 + pelle edits");
    assert.equal(has(w.macHome, "skills/cat/modified/references/new-upstream.md"), false);
    assert.equal(has(w.macHome, "skills/cat/modified/references"), false, "emptied dir pruned");
    assert.equal(await rd(w.hubHome, "skills/mac-only/SKILL.md"), "---\nname: mac-only\n---\nm");
    assert.equal(has(w.macHome, "skills/cat/optional"), false, "official optional skill stays per machine");
    assert.equal(has(w.hubHome, "skills/cat/modified/references"), false, "nothing pushed into the hub's dir");
    const parked = await listFiles(path.join(w.s.conflictsDir, "skills"));
    assert.equal(parked.length, 2);
    assert.match(parked[0]!, /^cat\/modified\/SKILL\.md\.conflict-mac-\d+$/);
    assert.match(parked[1]!, /^cat\/modified\/references\/new-upstream\.md\.conflict-mac-\d+$/);
    // Nothing deleted or overwritten without a snapshot.
    assert.deepEqual((await listFiles(w.s.historyDir)).map((f) => f.replace(/\.\d+$/, "")), [
      "skills/cat/modified/SKILL.md", "skills/cat/modified/references/new-upstream.md",
    ]);
    // Expected first-sync losers are info: recorded, kept, but no alert (no DM on every first sync).
    assert.deepEqual(r.conflicts, []);
    assert.equal(r.info.length, 2);
    const ledger = JSON.parse(await readFile(path.join(w.s.stateDir, "conflicts.json"), "utf8")) as { entries: Array<{ kind: string }> };
    assert.deepEqual(ledger.entries.map((e) => e.kind), ["first-sync", "first-sync"]);
    const clients = JSON.parse(await readFile(path.join(w.hubSettings.stateDir, "clients.json"), "utf8"));
    assert.equal(clients.mac.conflicts, 0);
    assert.equal(clients.mac.lastError, null);
    assert.equal(existsSync(w.hubSettings.needsAttentionPath), false);
  });

  test("idempotent: the next cycle changes nothing and logs 0 changes", async () => {
    const r = await cycle(w);
    assert.equal(r.changes, 0);
    assert.deepEqual(r.skipped, []);
    assert.match(await readFile(w.s.logPath, "utf8"), /INFO 0 changes/);
    const base = (await loadBase(w.s.baseDir))!;
    assert.deepEqual(base.scopeDirs, ["skills/cat/modified", "skills/mac-only", "skills/personal/ctx"]);
  });
});

describe("client steady state (milestone 4 checks)", () => {
  let w: World;
  before(async () => {
    w = await makeWorld();
    await cycle(w, { dryRun: true });
    await cycle(w, { firstSync: true });
    await rm(w.s.conflictsDir, { recursive: true, force: true });
  });
  after(async () => {
    w.hub.close();
    await rm(w.root, { recursive: true, force: true });
  });

  test("edit on the Mac: one cycle later byte-identical on the hub, with a hub history snapshot", async () => {
    const rel = "skills/personal/ctx/SKILL.md";
    const old = await readFile(path.join(w.hubHome, rel));
    await put(w.macHome, rel, "---\nname: ctx\n---\nedited on the mac ünï 😀\n", 0o644, 10_000);
    const r = await cycle(w);
    assert.equal(r.changes, 1);
    assert.ok((await readFile(path.join(w.hubHome, rel))).equals(await readFile(path.join(w.macHome, rel))));
    const hist = await listFiles(path.join(w.hubSettings.historyDir, "skills/personal/ctx"));
    assert.equal(hist.length, 1);
    assert.ok((await readFile(path.join(w.hubSettings.historyDir, "skills/personal/ctx", hist[0]!))).equals(old));
  });

  test("edit on the hub: pulled, with a local history snapshot", async () => {
    const rel = "skills/mac-only/SKILL.md";
    await put(w.hubHome, rel, "edited on pelle", 0o644, 10_000);
    assert.equal((await cycle(w)).changes, 1);
    assert.equal(await rd(w.macHome, rel), "edited on pelle");
    assert.ok((await listFiles(path.join(w.s.historyDir, "skills/mac-only"))).length >= 1);
  });

  test("same file edited on both sides: newer is live, loser in conflicts/, never in skills/", async () => {
    const rel = "skills/personal/ctx/SKILL.md";
    await put(w.macHome, rel, "mac version (older)", 0o644, 30_000);
    await put(w.hubHome, rel, "pelle version (newer)", 0o644, 5_000);
    const r = await cycle(w);
    assert.equal(r.conflicts.length, 1);
    assert.equal(await rd(w.macHome, rel), "pelle version (newer)");
    assert.equal(await rd(w.hubHome, rel), "pelle version (newer)");
    const parked = await listFiles(path.join(w.s.conflictsDir, "skills"));
    assert.equal(parked.length, 1);
    assert.match(parked[0]!, /^personal\/ctx\/SKILL\.md\.conflict-mac-\d+$/);
    assert.equal(await readFile(path.join(w.s.conflictsDir, "skills", parked[0]!), "utf8"), "mac version (older)");
    assert.deepEqual((await listFiles(path.join(w.macHome, "skills"))).filter((f) => f.includes(".conflict-")), []);

    await rm(w.s.conflictsDir, { recursive: true, force: true });
    await put(w.macHome, rel, "mac version (newer)", 0o644, 5_000);
    await put(w.hubHome, rel, "pelle version (older)", 0o644, 30_000);
    const r2 = await cycle(w);
    assert.equal(r2.conflicts.length, 1);
    assert.equal(await rd(w.hubHome, rel), "mac version (newer)");
    const parked2 = await listFiles(path.join(w.s.conflictsDir, "skills"));
    assert.match(parked2[0]!, /^personal\/ctx\/SKILL\.md\.conflict-pelle-\d+$/);
    assert.equal(await readFile(path.join(w.s.conflictsDir, "skills", parked2[0]!), "utf8"), "pelle version (older)");
    await rm(w.s.conflictsDir, { recursive: true, force: true });
  });

  test("delete on the Mac propagates to the hub (snapshot + tombstone); delete on the hub propagates back", async () => {
    await put(w.macHome, "skills/personal/ctx/references/a.md", "a", 0o644, 10_000);
    await cycle(w);
    assert.equal(has(w.hubHome, "skills/personal/ctx/references/a.md"), true);
    await rm(path.join(w.macHome, "skills/personal/ctx/references/a.md"));
    assert.equal((await cycle(w)).changes, 1);
    assert.equal(has(w.hubHome, "skills/personal/ctx/references"), false);
    const tomb = JSON.parse(await readFile(path.join(w.hubSettings.stateDir, "tombstones.json"), "utf8"));
    assert.ok("skills/personal/ctx/references/a.md" in tomb);

    await put(w.macHome, "skills/personal/ctx/references/b.md", "b", 0o644, 10_000);
    await cycle(w);
    await rm(path.join(w.hubHome, "skills/personal/ctx/references/b.md"));
    await rm(path.join(w.hubSettings.stateDir, "tombstones.json"), { force: true }); // correctness must not need it
    assert.equal((await cycle(w)).changes, 1);
    assert.equal(has(w.macHome, "skills/personal/ctx/references/b.md"), false);
    assert.ok((await listFiles(path.join(w.s.historyDir, "skills/personal/ctx/references"))).some((f) => f.startsWith("b.md.")));
  });

  test("deleted on one side, modified on the other: the modified file survives", async () => {
    const rel = "skills/mac-only/notes.md";
    await put(w.macHome, rel, "v1", 0o644, 10_000);
    await cycle(w);
    await rm(path.join(w.hubHome, ...rel.split("/")));
    await put(w.macHome, rel, "v2 modified", 0o644, 10_000);
    await cycle(w);
    assert.equal(await rd(w.hubHome, rel), "v2 modified");
    assert.equal(await rd(w.macHome, rel), "v2 modified");
  });

  test("exec bit travels; the rest of the local mode is kept", async () => {
    const rel = "skills/personal/ctx/scripts/run.sh";
    await chmod(path.join(w.macHome, ...rel.split("/")), 0o700);
    await cycle(w);
    await chmod(path.join(w.hubHome, ...rel.split("/")), 0o644);
    const t = new Date(Date.now() - 10_000);
    await utimes(path.join(w.hubHome, ...rel.split("/")), t, t);
    assert.equal((await cycle(w)).changes, 1);
    assert.equal((await stat(path.join(w.macHome, ...rel.split("/")))).mode & 0o777, 0o600);
  });

  test("a bundled skill modified on the Mac enters the scope and stays in it", async () => {
    const rel = "skills/cat/pristine/SKILL.md";
    await put(w.macHome, rel, "---\nname: pristine\n---\nv1 + mac edits", 0o644, 10_000);
    assert.equal((await cycle(w)).changes, 1);
    assert.equal(await rd(w.hubHome, rel), "---\nname: pristine\n---\nv1 + mac edits");
    assert.ok((await loadBase(w.s.baseDir))!.scopeDirs.includes("skills/cat/pristine"));
  });

  test("a file being written (< 2 s old) is deferred, then synced", async () => {
    const rel = "skills/mac-only/SKILL.md";
    await put(w.macHome, rel, "fresh", 0o644, 0);
    const r = await cycle(w, { busyWindowMs: 2000 });
    assert.deepEqual(r.skipped.map((x) => x.path), [rel]);
    assert.notEqual(await rd(w.hubHome, rel), "fresh");
    const t = new Date(Date.now() - 10_000);
    await utimes(path.join(w.macHome, ...rel.split("/")), t, t);
    await cycle(w, { busyWindowMs: 2000 });
    assert.equal(await rd(w.hubHome, rel), "fresh");
  });

  test("hub unreachable: clear error, nothing written", async () => {
    const dead = { ...w, hubUrl: "http://127.0.0.1:9" };
    await assert.rejects(runCycle(w.s, { hub: new HubClient(dead.hubUrl, TOKEN, 2000), busyWindowMs: 0 }), HubUnreachableError);
  });

  test("finally: idempotent", async () => {
    assert.equal((await cycle(w)).changes, 0);
    assert.equal(sha256(await readFile(path.join(w.hubHome, "skills/mac-only/SKILL.md"))), sha256(await readFile(path.join(w.macHome, "skills/mac-only/SKILL.md"))));
  });
});
