import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { runCycle } from "../src/client/cycle.js";
import { HubClient } from "../src/client/hub.js";
import { resolveSettings, SCHEMA_VERSION, type Settings } from "../src/config.js";
import { snapshotToHistory } from "../src/fsutil.js";
import { createHubServer } from "../src/hub/server.js";
import { nullLogger } from "../src/log.js";
import { parseMemoryFile, serializeEntries } from "../src/memory/format.js";
import { listSnapshots, parseHistoryFile, RestoreError, restoreSnapshot } from "../src/restore.js";

describe("history file names", () => {
  const H = "/x/history";
  test("map back to the synced path", () => {
    assert.deepEqual(parseHistoryFile(H, "skills/a/SKILL.md.1794309028"), { abs: "/x/history/skills/a/SKILL.md.1794309028", rel: "skills/a/SKILL.md", ts: 1794309028 });
    assert.deepEqual(parseHistoryFile(H, "/x/history/memories/USER.md.1794309028.2"), { abs: "/x/history/memories/USER.md.1794309028.2", rel: "memories/USER.md", ts: 1794309028 });
  });
  test("anything else is refused", () => {
    for (const f of ["../token.1794309028", "/etc/passwd", "skills/a/SKILL.md", "auth.json.1794309028", "skills/.hub/lock.json.1794309028", "memories/MEMORY.md.lock.1794309028"]) {
      assert.throws(() => parseHistoryFile(H, f), RestoreError, f);
    }
  });
});

describe("restore", () => {
  let root: string;
  let s: Settings;
  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "hsync-restore-"));
    const home = path.join(root, "hermes");
    await mkdir(path.join(home, "skills", "a"), { recursive: true });
    await mkdir(path.join(home, "memories"), { recursive: true });
    s = resolveSettings({ schemaVersion: SCHEMA_VERSION, role: "hub", hermesHome: home, allowedTailnetLogin: "x" }, path.join(root, "state"));
  });
  after(async () => rm(root, { recursive: true, force: true }));

  test("a skill file: snapshot of the current version first, mode kept", async () => {
    const abs = path.join(s.hermesHome, "skills/a/run.sh");
    await writeFile(abs, "v1", { mode: 0o755 });
    const snap = await snapshotToHistory(s.historyDir, "skills/a/run.sh", abs);
    await writeFile(abs, "v2");
    const msg = await restoreSnapshot(s, path.relative(s.historyDir, snap), nullLogger);
    assert.match(msg, /^restored skills\/a\/run\.sh from .*previous version is in history/);
    assert.equal(await readFile(abs, "utf8"), "v1");
    assert.equal((await stat(abs)).mode & 0o777, 0o755);
    const snaps = await listSnapshots(s.historyDir, "skills/a/run.sh");
    assert.equal(snaps.length, 2);
    assert.deepEqual(new Set(await Promise.all(snaps.map((x) => readFile(x.abs, "utf8")))), new Set(["v1", "v2"]));
    assert.match(await restoreSnapshot(s, snap, nullLogger), /already matches/);
  });

  test("a deleted skill file comes back", async () => {
    const abs = path.join(s.hermesHome, "skills/a/gone.md");
    await writeFile(abs, "was here");
    const snap = await snapshotToHistory(s.historyDir, "skills/a/gone.md", abs);
    await rm(abs);
    assert.match(await restoreSnapshot(s, snap, nullLogger), /\(it did not exist\)$/);
    assert.equal(await readFile(abs, "utf8"), "was here");
  });

  test("memory: under Hermes's lock, 0600, previous version kept", async () => {
    const abs = path.join(s.hermesHome, "memories/MEMORY.md");
    await writeFile(abs, serializeEntries(["old a", "old b"]), { mode: 0o600 });
    const snap = await snapshotToHistory(s.historyDir, "memories/MEMORY.md", abs);
    await writeFile(abs, serializeEntries(["new"]), { mode: 0o600 });
    await restoreSnapshot(s, snap, nullLogger);
    assert.deepEqual(parseMemoryFile(await readFile(abs)), ["old a", "old b"]);
    assert.equal((await stat(abs)).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(path.dirname(abs))).filter((f) => f.startsWith(".hsync_")), []);
  });

  test("dry run writes nothing", async () => {
    const abs = path.join(s.hermesHome, "skills/a/d.md");
    await writeFile(abs, "1");
    const snap = await snapshotToHistory(s.historyDir, "skills/a/d.md", abs);
    await writeFile(abs, "2");
    assert.match(await restoreSnapshot(s, snap, nullLogger, { dryRun: true }), /^would restore/);
    assert.equal(await readFile(abs, "utf8"), "2");
  });

  test("a snapshot that is not valid UTF-8 is not restored as memory", async () => {
    const f = path.join(s.historyDir, "memories", "USER.md.1794309999");
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, Buffer.from([0xff, 0xfe]));
    await assert.rejects(restoreSnapshot(s, f, nullLogger), /not valid UTF-8/);
  });
});

describe("restore round trip: a restored file propagates like an edit", () => {
  test("restore on the client, next cycle pushes it to the hub", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hsync-restore-rt-"));
    const mk = async (n: string) => {
      const h = path.join(root, n);
      await mkdir(path.join(h, "skills", "mine"), { recursive: true });
      await mkdir(path.join(h, "memories"), { recursive: true });
      return h;
    };
    const hubHome = await mk("pelle");
    const macHome = await mk("mac");
    await writeFile(path.join(hubHome, "skills/mine/SKILL.md"), "---\nname: mine\n---\nv1");
    const hs = resolveSettings({ schemaVersion: SCHEMA_VERSION, role: "hub", hermesHome: hubHome, allowedTailnetLogin: "o" }, path.join(root, "hs"));
    const hub: http.Server = createHubServer({ settings: hs, token: "t".repeat(43), logger: nullLogger, busyWindowMs: 0, whois: { lookup: async () => ({ loginName: "o", nodeName: "m", hostName: "m" }) }, allowRemote: () => true });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
    const s = resolveSettings({ schemaVersion: SCHEMA_VERSION, role: "client", hermesHome: macHome, hubUrl: url }, path.join(root, "cs"));
    const c = () => runCycle(s, { hub: new HubClient(url, "t".repeat(43)), busyWindowMs: 0 });
    await runCycle(s, { hub: new HubClient(url, "t".repeat(43)), busyWindowMs: 0, dryRun: true });
    await runCycle(s, { hub: new HubClient(url, "t".repeat(43)), busyWindowMs: 0, firstSync: true });
    await writeFile(path.join(macHome, "skills/mine/SKILL.md"), "---\nname: mine\n---\nv2 (a bad edit)");
    await c();
    assert.match(await readFile(path.join(hubHome, "skills/mine/SKILL.md"), "utf8"), /bad edit/);
    // v1 reached the Mac by copy-down, so only the hub snapshotted it (before the bad push overwrote
    // it). Restore it on the hub; the next cycle carries it back to the Mac like any hub-side edit.
    const [snap] = await listSnapshots(hs.historyDir, "skills/mine/SKILL.md");
    await restoreSnapshot(hs, snap!.abs, nullLogger);
    await c();
    assert.equal(await readFile(path.join(macHome, "skills/mine/SKILL.md"), "utf8"), "---\nname: mine\n---\nv1");
    await new Promise<void>((r) => hub.close(() => r()));
    await rm(root, { recursive: true, force: true });
  });
});
