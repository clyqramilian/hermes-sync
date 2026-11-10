import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { applyCandidate, ApplyError } from "../src/client/conflictsCmd.js";
import { FirstSyncRequired, runCycle } from "../src/client/cycle.js";
import { HubClient } from "../src/client/hub.js";
import { conflictId, Ledger } from "../src/conflicts.js";
import { resolveSettings, SCHEMA_VERSION, type Settings } from "../src/config.js";
import { createHubServer } from "../src/hub/server.js";
import { HubState } from "../src/hub/state.js";
import { fileLogger, nullLogger } from "../src/log.js";
import { entryKey, parseMemoryFile, serializeEntries } from "../src/memory/format.js";
import { mergeEntries, similarity } from "../src/memory/merge.js";

describe("memory merge (pure)", () => {
  const ser = (e: string[]) => serializeEntries(e).toString("utf8");
  const sortedByKey = (xs: string[]) => [...xs].sort((a, b) => (entryKey(a) < entryKey(b) ? -1 : 1));

  test("one side unchanged: the other side verbatim (order kept)", () => {
    assert.deepEqual(mergeEntries(["a", "b"], ["a", "b"], ["b", "a", "c"]).entries, ["b", "a", "c"]);
    assert.deepEqual(mergeEntries(["a", "b"], ["c", "a"], ["a", "b"]).entries, ["c", "a"]);
  });

  test("adds on both sides: surviving base in base order, then adds sorted by sha256", () => {
    const r = mergeEntries(["a", "b"], ["a", "b", "from mac"], ["a", "b", "from pelle"]);
    assert.deepEqual(r.entries, ["a", "b", ...sortedByKey(["from mac", "from pelle"])]);
  });

  test("a removal on either side wins over 'unchanged' on the other", () => {
    assert.deepEqual(mergeEntries(["a", "b", "c"], ["a", "c", "x"], ["a", "b", "c", "y"]).entries, ["a", "c", ...sortedByKey(["x", "y"])]);
  });

  test("two different edits of one entry: both versions survive and are flagged", () => {
    const base = ["Prefers dark mode in editors", "other"];
    const r = mergeEntries(base, ["Prefers dark mode in all editors", "other"], ["Prefers dark mode in editors and terminals", "other"]);
    assert.deepEqual(r.entries, ["other", ...sortedByKey(["Prefers dark mode in all editors", "Prefers dark mode in editors and terminals"])]);
    assert.equal(r.nearDuplicates.length, 1);
  });

  test("the same new entry on both sides appears once", () => {
    assert.deepEqual(mergeEntries(["a"], ["a", "n", "m"], ["a", "n", "k"]).entries, ["a", ...sortedByKey(["n", "m", "k"])]);
  });

  test("merging (A, B) and (B, A) is byte-identical (randomized)", () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pool = Array.from({ length: 30 }, (_, i) => `entry ${i} ${"ü😀x".repeat(i % 4)}`);
    const pick = (n: number) => [...new Set(Array.from({ length: n }, () => pool[Math.floor(rnd() * pool.length)]!))];
    const mutate = (base: string[]) => {
      let out = base.filter(() => rnd() > 0.3);
      if (rnd() > 0.5) out = [...out, ...pick(3)];
      if (rnd() > 0.8) out.reverse();
      return [...new Set(out)];
    };
    for (let i = 0; i < 500; i++) {
      const base = pick(8);
      const a = mutate(base);
      const b = mutate(base);
      assert.equal(ser(mergeEntries(base, a, b).entries), ser(mergeEntries(base, b, a).entries), `case ${i}`);
    }
  });

  test("similarity", () => {
    assert.ok(similarity("Prefers dark mode in editors", "prefers  dark mode in all editors") > 0.8);
    assert.ok(similarity("Prefers dark mode in editors", "Lives in Stockholm") < 0.5);
    assert.equal(similarity("x", "y"), 0);
  });
});

// ---------------------------------------------------------------------------------------------

const TOKEN = "m".repeat(43);
const ME = { loginName: "o@example.com", nodeName: "mac.ts.net", hostName: "mac" };
type W = { root: string; hubHome: string; macHome: string; hub: http.Server; hubUrl: string; s: Settings; hs: Settings };

async function writeMem(home: string, file: "MEMORY.md" | "USER.md", entries: string[] | Buffer): Promise<void> {
  await mkdir(path.join(home, "memories"), { recursive: true });
  await writeFile(path.join(home, "memories", file), Buffer.isBuffer(entries) ? entries : serializeEntries(entries), { mode: 0o600 });
}
const readMem = async (home: string, file = "MEMORY.md") => parseMemoryFile(await readFile(path.join(home, "memories", file)));
const rawMem = (home: string, file = "MEMORY.md") => readFile(path.join(home, "memories", file));

async function world(opts: { hubLimit?: number; macLimit?: number; hubMem?: string[]; macMem?: string[] } = {}): Promise<W> {
  const root = await mkdtemp(path.join(os.tmpdir(), "hsync-mem-"));
  const hubHome = path.join(root, "pelle");
  const macHome = path.join(root, "mac");
  for (const [home, limit] of [[hubHome, opts.hubLimit ?? 2200], [macHome, opts.macLimit ?? 2200]] as const) {
    await mkdir(path.join(home, "skills"), { recursive: true });
    await mkdir(path.join(home, "memories"), { recursive: true });
    await writeFile(path.join(home, "config.yaml"), `memory:\n  memory_char_limit: ${limit}\n  user_char_limit: 1375\n`);
  }
  if (opts.hubMem) await writeMem(hubHome, "MEMORY.md", opts.hubMem);
  if (opts.macMem) await writeMem(macHome, "MEMORY.md", opts.macMem);
  const hs = resolveSettings({ schemaVersion: SCHEMA_VERSION, role: "hub", hermesHome: hubHome, allowedTailnetLogin: ME.loginName, host: "pelle" }, path.join(root, "hub-state"));
  const hub = createHubServer({ settings: hs, token: TOKEN, logger: nullLogger, busyWindowMs: 0, whois: { lookup: async () => ME }, allowRemote: () => true });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
  const hubUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
  const stateDir = path.join(root, "mac-state");
  await mkdir(stateDir, { recursive: true });
  const s = resolveSettings({ schemaVersion: SCHEMA_VERSION, role: "client", hermesHome: macHome, hubUrl, host: "mac" }, stateDir);
  return { root, hubHome, macHome, hub, hubUrl, s, hs };
}

const client = (w: W) => new HubClient(w.hubUrl, TOKEN);
const cycle = (w: W, o: { dryRun?: boolean; firstSync?: boolean; lockTimeoutMs?: number } = {}) => {
  const lines: string[] = [];
  return runCycle(w.s, {
    dryRun: o.dryRun, firstSync: o.firstSync, busyWindowMs: 0, hub: client(w), logger: fileLogger(w.s.logPath),
    print: (l) => lines.push(l), lock: { lockTimeoutMs: o.lockTimeoutMs ?? 5000 },
  }).then((r) => ({ ...r, lines }));
};
async function firstSync(w: W) {
  await cycle(w, { dryRun: true });
  return cycle(w, { firstSync: true });
}
async function close(w: W) {
  await new Promise<void>((r) => w.hub.close(() => r()));
  await rm(w.root, { recursive: true, force: true });
}

describe("memory sync: first sync", () => {
  let w: W;
  afterEach(async () => close(w));

  test("Mac without memory files: copy down, byte-identical, 0600", async () => {
    w = await world({ hubMem: ["pelle one", "pelle two"] });
    const r = await firstSync(w);
    assert.equal(r.memory[0]!.kind, "copy-down");
    assert.ok((await rawMem(w.macHome)).equals(await rawMem(w.hubHome)));
    assert.equal((await stat(path.join(w.macHome, "memories/MEMORY.md"))).mode & 0o777, 0o600);
    assert.equal((await cycle(w)).changes, 0);
  });

  test("Mac with its own entries: hub wins, Mac-only entries parked as info (no alert), gated by --first-sync", async () => {
    w = await world({ hubMem: ["shared", "pelle only"], macMem: ["shared", "mac only"] });
    const dry = await cycle(w, { dryRun: true });
    assert.ok(dry.lines.some((l) => /^  memory memories\/MEMORY\.md: hub wins \(write here\); .*1 local-only entries go to conflicts\/ \(info\)/.test(l)), dry.lines.join("\n"));
    const r = await cycle(w, { firstSync: true });
    assert.deepEqual(await readMem(w.macHome), ["shared", "pelle only"]);
    assert.deepEqual(r.info, [r.info.find((f) => f.startsWith("memories/MEMORY.md.first-sync-mac-"))!]);
    assert.deepEqual(parseMemoryFile(await readFile(path.join(w.s.conflictsDir, r.info[0]!))), ["mac only"]);
    const c = (await Ledger.load(w.s.stateDir, w.s.conflictsDir)).counts();
    assert.deepEqual(c, { conflicts: 0, overLimit: 0, info: 1 });
    assert.equal(existsSync(w.hs.needsAttentionPath), false);
  });

  test("an already-synced client meeting memory for the first time is gated too", async () => {
    w = await world({ hubMem: ["pelle"] });
    await firstSync(w); // skills + MEMORY.md
    await rm(path.join(w.s.baseDir, "memories"), { recursive: true }); // as if memory sync were new
    await writeMem(w.macHome, "MEMORY.md", ["pelle", "written on the mac before m5"]);
    await assert.rejects(cycle(w), FirstSyncRequired);
    await cycle(w, { dryRun: true });
    const r = await cycle(w, { firstSync: true });
    assert.equal(r.info.length, 1);
    assert.deepEqual(await readMem(w.macHome), ["pelle"]);
  });
});

describe("memory sync: SPEC milestone 5 checks", () => {
  let w: W;
  const BASE = ["Base entry one.", "Base entry two."];
  beforeEach(async () => {
    w = await world({ hubMem: BASE, hubLimit: 2200, macLimit: 2200 });
    await firstSync(w);
  });
  afterEach(async () => close(w));

  test("one entry added on each side while apart: both files hold both entries, byte-identical", async () => {
    await writeMem(w.macHome, "MEMORY.md", [...BASE, "Added on the Mac."]);
    await writeMem(w.hubHome, "MEMORY.md", [...BASE, "Added on pelle."]);
    const r = await cycle(w);
    assert.equal(r.changes, 1);
    const want = mergeEntries(BASE, [...BASE, "Added on the Mac."], [...BASE, "Added on pelle."]).entries;
    assert.deepEqual(await readMem(w.macHome), want);
    assert.ok((await rawMem(w.macHome)).equals(await rawMem(w.hubHome)));
    assert.ok((await rawMem(w.macHome)).equals(serializeEntries(want)));
    assert.equal((await cycle(w)).changes, 0);
    const dry = await cycle(w, { dryRun: true });
    assert.ok(dry.lines.includes("  skills: no changes") && dry.lines.includes("  memory: no changes"), dry.lines.join("\n"));
  });

  test("an entry deleted on the Mac is gone on pelle", async () => {
    await writeMem(w.macHome, "MEMORY.md", ["Base entry two."]);
    await cycle(w);
    assert.deepEqual(await readMem(w.hubHome), ["Base entry two."]);
  });

  test("two edits of the same entry: both versions plus a near-duplicate log line", async () => {
    await writeMem(w.macHome, "MEMORY.md", ["Milian prefers short answers, with code first and no filler.", "Base entry two."]);
    await writeMem(w.hubHome, "MEMORY.md", ["Milian prefers short answers with code first.", "Base entry two."]);
    await cycle(w);
    const got = await readMem(w.hubHome);
    assert.ok(got.includes("Milian prefers short answers, with code first and no filler.") && got.includes("Milian prefers short answers with code first."));
    assert.ok(!got.includes("Base entry one."));
    assert.ok((await rawMem(w.macHome)).equals(await rawMem(w.hubHome)));
    const log = await readFile(w.s.logPath, "utf8");
    assert.match(log, /WARN near-duplicate path=memories\/MEMORY\.md a=[0-9a-f]{12} b=[0-9a-f]{12}/);
    assert.doesNotMatch(log, /prefers/, "the log never contains entry text");
  });

  test("history snapshot before every overwrite, on both sides", async () => {
    await writeMem(w.hubHome, "MEMORY.md", [...BASE, "x"]);
    await writeMem(w.macHome, "MEMORY.md", [...BASE, "y"]);
    await cycle(w);
    const { readdir } = await import("node:fs/promises");
    assert.equal((await readdir(path.join(w.s.historyDir, "memories"))).length, 1, "first-sync copy-down had nothing to snapshot; this merge did");
    assert.equal((await readdir(path.join(w.hs.historyDir, "memories"))).length, 1);
  });

  test("a local file that vanished is restored, never read as 'delete everything'", async () => {
    await rm(path.join(w.macHome, "memories/MEMORY.md"));
    await cycle(w);
    assert.deepEqual(await readMem(w.hubHome), BASE);
    assert.deepEqual(await readMem(w.macHome), BASE);
  });

  test("Hermes holding the Mac's lock: memory skipped quietly, retried next cycle", async () => {
    await writeMem(w.hubHome, "MEMORY.md", [...BASE, "new on pelle"]);
    const abs = path.join(w.macHome, "memories/MEMORY.md");
    const holder = spawn("python3", ["-I", "-c", "import fcntl,os,sys,time\nfd=os.open(sys.argv[1]+'.lock',os.O_RDWR|os.O_CREAT,0o600)\nfcntl.flock(fd,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(4)", abs], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((r) => holder.stdout.once("data", () => r()));
    const r = await cycle(w, { lockTimeoutMs: 300 });
    holder.kill();
    assert.deepEqual(r.skipped.map((x) => x.path), ["memories/MEMORY.md"]);
    assert.deepEqual(await readMem(w.macHome), BASE);
    const st = JSON.parse(await readFile(path.join(w.s.stateDir, "status.json"), "utf8"));
    assert.equal(st.lastError, null, "a busy lock is not an error");
    await new Promise((res) => setTimeout(res, 100));
    await cycle(w);
    assert.deepEqual(await readMem(w.macHome), [...BASE, "new on pelle"]);
  });
});

describe("memory sync: over the limit", () => {
  let w: W;
  // 2200 is the real limit; pelle's MEMORY.md sits at 2152. Use the same numbers.
  const big = (tag: string, n: number) => `${tag}: ${"x".repeat(n - tag.length - 2)}`;
  const BASE = [big("one", 700), big("two", 700), big("three", 700)]; // 2106 chars joined
  // Each side alone: 2106 + 3 + 59 = 2168 (fits, like pelle's 2152). Merged: 2230 (over 2200).
  const MAC_ADD = "Mac adds sixty characters of brand-new memory to the store.";
  const PELLE_ADD = "Pelle adds sixty characters of new memory to the store too.";
  beforeEach(async () => {
    w = await world({ hubMem: BASE });
    await firstSync(w);
  });
  afterEach(async () => close(w));

  test("a merge over 2200 chars is not written; conflicts/ holds the exact merged text", async () => {
    const mac = [...BASE, MAC_ADD];
    const pelle = [...BASE, PELLE_ADD];
    await writeMem(w.macHome, "MEMORY.md", mac);
    await writeMem(w.hubHome, "MEMORY.md", pelle);
    const macBefore = await rawMem(w.macHome);
    const hubBefore = await rawMem(w.hubHome);
    const r = await cycle(w);
    assert.ok((await rawMem(w.macHome)).equals(macBefore), "Mac untouched");
    assert.ok((await rawMem(w.hubHome)).equals(hubBefore), "pelle untouched");
    assert.equal(r.conflicts.length, 1);
    assert.match(r.conflicts[0]!, /^memories\/MEMORY\.md-\d+\.md$/);
    const candidate = await readFile(path.join(w.s.conflictsDir, r.conflicts[0]!));
    // Exactly the bytes the merge would have written: canonical, no trailing newline.
    assert.ok(candidate.equals(serializeEntries(mergeEntries(BASE, mac, pelle).entries)));
    assert.equal(candidate.at(-1) !== 0x0a, true);
    // Alerts: status overLimit=1 on the hub, NEEDS_ATTENTION written.
    const u = await new HubState(w.hs).union();
    assert.equal(u.hosts.mac!.overLimit, 1);
    assert.equal(existsSync(w.hs.needsAttentionPath), true);
    assert.match(await readFile(w.s.logPath, "utf8"), /WARN over-limit path=memories\/MEMORY\.md chars=2230 limit=2200/);
    // Repeating the cycle does not pile up candidates or re-alert.
    const r2 = await cycle(w);
    assert.deepEqual(r2.conflicts, []);
    assert.equal((await Ledger.load(w.s.stateDir, w.s.conflictsDir)).list().filter((e) => e.kind === "over-limit").length, 1);
  });

  test("prune the candidate and apply it: both sides get exactly it, pruned entries stay gone, alert clears", async () => {
    await writeMem(w.macHome, "MEMORY.md", [...BASE, MAC_ADD]);
    await writeMem(w.hubHome, "MEMORY.md", [...BASE, PELLE_ADD]);
    const r = await cycle(w);
    const candPath = path.join(w.s.conflictsDir, r.conflicts[0]!);
    const merged = parseMemoryFile(await readFile(candPath));
    const pruned = merged.filter((e) => !e.startsWith("two:"));
    // Hand-edited: a trailing newline and blank lines around § are fine.
    await writeFile(candPath, pruned.join("\n\n§\n\n") + "\n");
    const id = conflictId(r.conflicts[0]!);
    assert.match(await applyCandidate(w.s, client(w), id, nullLogger), /now the applied candidate/);
    assert.ok((await rawMem(w.macHome)).equals(serializeEntries(pruned)));
    assert.ok((await rawMem(w.hubHome)).equals(serializeEntries(pruned)));
    assert.equal((await cycle(w)).changes, 0, "the pruned entry does not come back");
    assert.deepEqual(await readMem(w.hubHome), pruned);
    assert.equal((await Ledger.load(w.s.stateDir, w.s.conflictsDir)).counts().overLimit, 0);
    assert.equal(existsSync(w.hs.needsAttentionPath), false);
    assert.equal(existsSync(candPath), true, "the candidate file stays for history");
  });

  test("apply is refused if either side changed since the candidate, or it is still over", async () => {
    await writeMem(w.macHome, "MEMORY.md", [...BASE, MAC_ADD]);
    await writeMem(w.hubHome, "MEMORY.md", [...BASE, PELLE_ADD]);
    const r = await cycle(w);
    const id = conflictId(r.conflicts[0]!);
    await assert.rejects(applyCandidate(w.s, client(w), id, nullLogger), /still over the limit/);
    await writeFile(path.join(w.s.conflictsDir, r.conflicts[0]!), serializeEntries(BASE));
    await writeMem(w.hubHome, "MEMORY.md", [...BASE, PELLE_ADD, "and more"]);
    await assert.rejects(applyCandidate(w.s, client(w), id, nullLogger), (e: unknown) => e instanceof ApplyError && /changed on the hub/.test((e as Error).message));
  });

  test("pruning in Hermes instead: the next cycle merges and the over-limit item resolves itself", async () => {
    await writeMem(w.macHome, "MEMORY.md", [...BASE, MAC_ADD]);
    await writeMem(w.hubHome, "MEMORY.md", [...BASE, PELLE_ADD]);
    await cycle(w);
    await writeMem(w.macHome, "MEMORY.md", [BASE[0]!, BASE[2]!, MAC_ADD]);
    await cycle(w);
    const got = await readMem(w.hubHome);
    assert.ok(!got.includes(BASE[1]!) && got.includes(PELLE_ADD));
    assert.equal((await Ledger.load(w.s.stateDir, w.s.conflictsDir)).counts().overLimit, 0);
  });

  test("near-duplicates are logged once even when the merge is over the limit", async () => {
    const edited = (who: string) => BASE[0]!.slice(0, -12) + ` edited ${who}`;
    await writeMem(w.macHome, "MEMORY.md", [edited("mac"), BASE[1]!, BASE[2]!, MAC_ADD]);
    await writeMem(w.hubHome, "MEMORY.md", [edited("pelle"), BASE[1]!, BASE[2]!, PELLE_ADD]);
    const count = async (needle: string) => (await readFile(w.s.logPath, "utf8")).split("\n").filter((l) => l.includes(needle)).length;
    await cycle(w);
    const near = await count("near-duplicate");
    assert.ok(near >= 1, "the edited pair is flagged although the merge is over the limit");
    assert.equal(await count("WARN over-limit"), 1);
    await cycle(w);
    assert.equal(await count("near-duplicate"), near, "the repeat cycle does not log again");
    assert.equal(await count("WARN over-limit"), 1);
  });

  test("the smaller of the two machines' limits applies", async () => {
    await close(w);
    w = await world({ hubMem: ["a".repeat(50)], hubLimit: 2200, macLimit: 60 });
    await cycle(w, { dryRun: true });
    await cycle(w, { firstSync: true });
    await writeMem(w.hubHome, "MEMORY.md", ["a".repeat(50), "b".repeat(20)]);
    const r = await cycle(w);
    assert.equal(r.conflicts.length, 1, "73 chars fit the hub's 2200 but not the Mac's 60");
  });
});

describe("conflicts --ack", () => {
  test("acknowledged items stop alerting; files stay; first-sync items never alert", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hsync-ack-"));
    const cdir = path.join(root, "conflicts");
    await mkdir(path.join(cdir, "skills/a"), { recursive: true });
    await writeFile(path.join(cdir, "skills/a/SKILL.md.conflict-mac-1"), "x");
    await writeFile(path.join(cdir, "skills/a/x.md.conflict-mac-2"), "y");
    const l = await Ledger.load(root, cdir);
    l.add({ kind: "first-sync", path: "skills/b/SKILL.md", file: "skills/a/x.md.conflict-mac-2", host: "mac", at: "2026-11-10T00:00:00Z" });
    assert.deepEqual(l.counts(), { conflicts: 1, overLimit: 0, info: 1 });
    assert.equal(l.ack(conflictId("skills/a/SKILL.md.conflict-mac-1").slice(0, 6)), 1);
    assert.deepEqual(l.counts(), { conflicts: 0, overLimit: 0, info: 1 });
    await l.save();
    const again = await Ledger.load(root, cdir);
    assert.deepEqual(again.counts(), { conflicts: 0, overLimit: 0, info: 1 });
    assert.equal(existsSync(path.join(cdir, "skills/a/SKILL.md.conflict-mac-1")), true);
    assert.throws(() => again.ack("ffffffff"), /no conflict/);
    await rm(root, { recursive: true, force: true });
  });
});

after(() => undefined);
