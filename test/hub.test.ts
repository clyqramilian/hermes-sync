import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { resolveSettings, SCHEMA_VERSION, type Settings } from "../src/config.js";
import { sha256 } from "../src/fsutil.js";
import { parseMemoryLimits } from "../src/hermesConfig.js";
import { nullLogger } from "../src/log.js";
import { serializeEntries } from "../src/memory/format.js";
import { BindError, isTailnetAddress, resolveBindAddress } from "../src/hub/net.js";
import { createHubServer } from "../src/hub/server.js";
import { HubState, STALE_CLIENT_MS } from "../src/hub/state.js";
import { CachedWhois, identityAllowed, parseWhoisJson, type Whois, type WhoisIdentity } from "../src/hub/whois.js";
import { dirHash } from "../src/skills/bundled.js";

const TOKEN = "t".repeat(43);
const LOGIN = "owner@example.com";
const ME: WhoisIdentity = { loginName: LOGIN, nodeName: "macbook.tail1234.ts.net", hostName: "macbook" };

class FakeWhois implements Whois {
  calls = 0;
  answer: WhoisIdentity | null | "throw" = ME;
  async lookup(): Promise<WhoisIdentity | null> {
    this.calls++;
    if (this.answer === "throw") throw new Error("tailscaled down");
    return this.answer;
  }
}

type Ctx = { home: string; state: string; s: Settings; server: http.Server; base: string; whois: FakeWhois; now: { t: number } };

async function makeHome(home: string): Promise<void> {
  const w = async (rel: string, data: string | Buffer, mode = 0o644) => {
    const p = path.join(home, ...rel.split("/"));
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, data, { mode });
  };
  await w("memories/MEMORY.md", serializeEntries(["first", "second"]), 0o600);
  await w("memories/USER.md", serializeEntries(["user"]), 0o600);
  await w("memories/MEMORY.md.lock", "", 0o600);
  await w("config.yaml", "model: x\nmemory:\n  memory_enabled: true\n  memory_char_limit: 120   # small for tests\n  user_char_limit: 60\n");
  await w(".env", "SECRET=do-not-serve");
  await w("auth.json", "{}");
  await w("skills/cat/mine/SKILL.md", "---\nname: mine\n---\nbody");
  await w("skills/cat/mine/scripts/run.sh", "#!/bin/sh\necho hi\n", 0o755);
  await w("skills/cat/bundled/SKILL.md", "---\nname: bundled-one\n---\nb");
  await w("skills/cat/DESCRIPTION.md", "category");
  await w("skills/.usage.json", "{}");
  await w("skills/.locks/abc.lock", "");
  await w("skills/.hub/lock.json", "{}");
  await w("skills/.bundled_manifest", `bundled-one:${await dirHash(path.join(home, "skills", "cat", "bundled"))}\n`);
  await w("hermes-agent/skills/cat/DESCRIPTION.md", "category");
}

async function start(opts: { allowRemote?: (ip: string) => boolean; busyWindowMs?: number; lockTimeoutMs?: number } = {}): Promise<Ctx> {
  const root = await mkdtemp(path.join(os.tmpdir(), "hsync-hub-"));
  const home = path.join(root, "hermes");
  const stateDir = path.join(root, "state");
  await makeHome(home);
  await mkdir(stateDir, { recursive: true });
  const s = resolveSettings(
    { schemaVersion: SCHEMA_VERSION, role: "hub", hermesHome: home, allowedTailnetLogin: LOGIN, host: "pelle-test" },
    stateDir,
  );
  const whois = new FakeWhois();
  const now = { t: Date.now() };
  const server = createHubServer({
    settings: s, token: TOKEN, whois, logger: nullLogger,
    allowRemote: opts.allowRemote ?? (() => true),
    busyWindowMs: opts.busyWindowMs ?? 0,
    lock: { lockTimeoutMs: opts.lockTimeoutMs ?? 5000 },
    now: () => now.t,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { home, state: stateDir, s, server, base, whois, now };
}

async function stop(c: Ctx): Promise<void> {
  await new Promise<void>((r) => c.server.close(() => r()));
  await rm(path.dirname(c.home), { recursive: true, force: true });
}

function req(c: Ctx, method: string, p: string, init: { body?: string | Buffer; headers?: Record<string, string>; token?: string | null } = {}) {
  const headers: Record<string, string> = { ...init.headers };
  if (init.token !== null) headers.authorization = `Bearer ${init.token ?? TOKEN}`;
  const body = init.body === undefined || typeof init.body === "string" ? init.body : new Uint8Array(init.body);
  return fetch(c.base + p, { method, headers, body });
}

const q = (p: string) => `/file?path=${encodeURIComponent(p)}`;

describe("hub auth gates", () => {
  let c: Ctx;
  before(async () => (c = await start()));
  after(async () => stop(c));

  test("no token: 401, whois not consulted", async () => {
    const calls = c.whois.calls;
    const r = await req(c, "GET", "/manifest", { token: null });
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("www-authenticate"), "Bearer");
    assert.equal(c.whois.calls, calls);
  });
  test("wrong token: 401", async () => {
    assert.equal((await req(c, "GET", "/manifest", { token: "x".repeat(43) })).status, 401);
    assert.equal((await req(c, "GET", "/manifest", { token: null, headers: { authorization: `Basic ${TOKEN}` } })).status, 401);
  });
  test("whois fails (error or no answer): 403, fail closed", async () => {
    for (const answer of ["throw", null] as const) {
      c.whois.answer = answer;
      const r = await req(c, "GET", "/manifest");
      assert.equal(r.status, 403);
      assert.match(((await r.json()) as { error: string }).error, /whois failed/);
    }
    c.whois.answer = ME;
  });
  test("whois names another login: 403", async () => {
    c.whois.answer = { ...ME, loginName: "someone-else@example.com" };
    assert.equal((await req(c, "GET", "/manifest")).status, 403);
    c.whois.answer = ME;
  });
  test("valid token and identity: 200", async () => {
    assert.equal((await req(c, "GET", "/manifest")).status, 200);
  });
  test("unknown route 404, wrong method 405", async () => {
    assert.equal((await req(c, "GET", "/nope")).status, 404);
    assert.equal((await req(c, "POST", "/manifest")).status, 405);
  });
});

describe("hub source-address gate (default policy)", () => {
  let c: Ctx;
  before(async () => (c = await start({ allowRemote: undefined })));
  after(async () => stop(c));

  test("loopback is not a tailnet address: 403 even with a valid token, whois not consulted", async () => {
    // start() with allowRemote undefined still passes a function; rebuild with the real default:
    await new Promise<void>((r) => c.server.close(() => r()));
    c.server = createHubServer({ settings: c.s, token: TOKEN, whois: c.whois, logger: nullLogger });
    await new Promise<void>((r) => c.server.listen(0, "127.0.0.1", r));
    c.base = `http://127.0.0.1:${(c.server.address() as AddressInfo).port}`;
    const calls = c.whois.calls;
    const r = await req(c, "GET", "/manifest");
    assert.equal(r.status, 403);
    assert.deepEqual(await r.json(), { error: "not a tailnet address" });
    assert.equal(c.whois.calls, calls);
  });
});

describe("hub manifest and reads", () => {
  let c: Ctx;
  before(async () => (c = await start()));
  after(async () => stop(c));

  test("manifest: allowlist only, exec bit, bundled provenance, hub limits", async () => {
    const m = (await (await req(c, "GET", "/manifest")).json()) as {
      files: Record<string, { sha256: string; exec: boolean; size: number }>;
      bundledPristine: string[]; bundledPristineLoose: string[]; limits: unknown; tombstones: unknown; protocol: number;
    };
    assert.deepEqual(Object.keys(m.files).sort(), [
      "memories/MEMORY.md", "memories/USER.md",
      "skills/cat/DESCRIPTION.md", "skills/cat/bundled/SKILL.md", "skills/cat/mine/SKILL.md", "skills/cat/mine/scripts/run.sh",
    ]);
    assert.equal(m.files["skills/cat/mine/scripts/run.sh"]!.exec, true);
    assert.equal(m.files["skills/cat/mine/SKILL.md"]!.exec, false);
    assert.equal(m.files["memories/MEMORY.md"]!.sha256, sha256(serializeEntries(["first", "second"])));
    assert.deepEqual(m.bundledPristine, ["skills/cat/bundled"]);
    assert.deepEqual(m.bundledPristineLoose, ["skills/cat/DESCRIPTION.md"]);
    assert.deepEqual(m.limits, { memory: 120, user: 60 });
    assert.deepEqual(m.tombstones, {});
    assert.equal(m.protocol, 1);
  });

  test("GET /file returns bytes with sha and exec headers; memory is read under the lock", async () => {
    const r = await req(c, "GET", q("skills/cat/mine/scripts/run.sh"));
    assert.equal(r.status, 200);
    const body = Buffer.from(await r.arrayBuffer());
    assert.equal(r.headers.get("x-hsync-sha256"), sha256(body));
    assert.equal(r.headers.get("x-hsync-exec"), "1");
    const m = await req(c, "GET", q("memories/MEMORY.md"));
    assert.equal(Buffer.from(await m.arrayBuffer()).toString(), "first\n§\nsecond");
  });

  test("secrets and anything outside the allowlist are refused", async () => {
    for (const p of ["../../.env", ".env", "auth.json", "config.yaml", "skills/.usage.json", "skills/.hub/lock.json",
      "memories/MEMORY.md.lock", "/etc/passwd", "skills/../auth.json"]) {
      const r = await req(c, "GET", q(p));
      assert.equal(r.status, 400, p);
      assert.match(((await r.json()) as { error: string }).error, /^path rejected/, p);
    }
    assert.equal((await req(c, "GET", "/file")).status, 400);
  });

  test("absent file: 404", async () => {
    assert.equal((await req(c, "GET", q("skills/cat/none.md"))).status, 404);
  });

  test("symlinks are refused even inside skills/", async () => {
    const { symlink } = await import("node:fs/promises");
    await symlink(path.join(c.home, ".env"), path.join(c.home, "skills", "cat", "mine", "leak.md"));
    assert.equal((await req(c, "GET", q("skills/cat/mine/leak.md"))).status, 403);
    const m = (await (await req(c, "GET", "/manifest")).json()) as { files: object; skipped: unknown[] };
    assert.ok(!("skills/cat/mine/leak.md" in m.files));
    assert.deepEqual(m.skipped, [{ path: "skills/cat/mine/leak.md", reason: "symlink" }]);
    await rm(path.join(c.home, "skills", "cat", "mine", "leak.md"));
  });
});

describe("hub writes", () => {
  let c: Ctx;
  beforeEach(async () => (c = await start()));
  afterEach(async () => stop(c));

  test("PUT with a stale If-Match: 409 with the current sha, nothing written", async () => {
    const p = "skills/cat/mine/SKILL.md";
    const before = await readFile(path.join(c.home, p));
    const r = await req(c, "PUT", q(p), { body: "new", headers: { "if-match": sha256(Buffer.from("old guess")) } });
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: "If-Match does not match current content", current: sha256(before) });
    assert.ok((await readFile(path.join(c.home, p))).equals(before));
  });

  test("PUT without If-Match: 428; malformed: 400; body over 1 MB: 413", async () => {
    const p = "skills/cat/mine/SKILL.md";
    assert.equal((await req(c, "PUT", q(p), { body: "x" })).status, 428);
    assert.equal((await req(c, "PUT", q(p), { body: "x", headers: { "if-match": "nope" } })).status, 400);
    const big = Buffer.alloc(1024 * 1024 + 1);
    assert.equal((await req(c, "PUT", q(p), { body: big, headers: { "if-match": "absent" } })).status, 413);
  });

  test("PUT with the right If-Match: written, history snapshot, mode kept", async () => {
    const p = "skills/cat/mine/scripts/run.sh";
    const abs = path.join(c.home, p);
    const old = await readFile(abs);
    const r = await req(c, "PUT", q(p), { body: "#!/bin/sh\necho new\n", headers: { "if-match": sha256(old) } });
    assert.equal(r.status, 200);
    assert.equal(await readFile(abs, "utf8"), "#!/bin/sh\necho new\n");
    assert.equal((await stat(abs)).mode & 0o777, 0o755);
    const hist = await readdir(path.join(c.state, "history", "skills", "cat", "mine", "scripts"));
    assert.equal(hist.length, 1);
    assert.match(hist[0]!, /^run\.sh\.\d+$/);
    assert.ok((await readFile(path.join(c.state, "history", "skills", "cat", "mine", "scripts", hist[0]!))).equals(old));
  });

  test("create with If-Match: absent; exec header sets 0755, otherwise 0644; dirs created", async () => {
    let r = await req(c, "PUT", q("skills/new/deep/SKILL.md"), { body: "n", headers: { "if-match": "absent" } });
    assert.equal(r.status, 200);
    assert.equal((await stat(path.join(c.home, "skills/new/deep/SKILL.md"))).mode & 0o777, 0o644);
    r = await req(c, "PUT", q("skills/new/deep/x.sh"), { body: "x", headers: { "if-match": "absent", "x-hsync-exec": "1" } });
    assert.equal((await stat(path.join(c.home, "skills/new/deep/x.sh"))).mode & 0o777, 0o755);
    r = await req(c, "PUT", q("skills/new/deep/x.sh"), { body: "x", headers: { "if-match": "absent" } });
    assert.equal(r.status, 409, "absent no longer matches");
  });

  test("exec bit can be cleared without touching the rest of the mode", async () => {
    const p = "skills/cat/mine/scripts/run.sh";
    const abs = path.join(c.home, p);
    await chmod(abs, 0o750);
    const cur = sha256(await readFile(abs));
    const r = await req(c, "PUT", q(p), { body: await readFile(abs), headers: { "if-match": cur, "x-hsync-exec": "0" } });
    assert.equal(r.status, 200);
    assert.equal((await stat(abs)).mode & 0o777, 0o640);
  });

  test("busy file (modified < 2 s ago): 503 with Retry-After", async () => {
    await stop(c);
    c = await start({ busyWindowMs: 2000 });
    const p = "skills/cat/mine/SKILL.md";
    const abs = path.join(c.home, p);
    await writeFile(abs, "just written");
    const r = await req(c, "PUT", q(p), { body: "x", headers: { "if-match": sha256(Buffer.from("just written")) } });
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("retry-after"), "2");
    const old = new Date(Date.now() - 10_000);
    await utimes(abs, old, old);
    assert.equal((await req(c, "PUT", q(p), { body: "x", headers: { "if-match": sha256(Buffer.from("just written")) } })).status, 200);
  });

  test("DELETE: If-Match checked, history first, empty dirs pruned, tombstone in manifest", async () => {
    const p = "skills/cat/mine/scripts/run.sh";
    const abs = path.join(c.home, p);
    const cur = sha256(await readFile(abs));
    assert.equal((await req(c, "DELETE", q(p), { headers: { "if-match": sha256(Buffer.from("stale")) } })).status, 409);
    const r = await req(c, "DELETE", q(p), { headers: { "if-match": cur } });
    assert.equal(r.status, 200);
    assert.equal(existsSync(abs), false);
    assert.equal(existsSync(path.dirname(abs)), false, "empty scripts/ removed");
    assert.equal(existsSync(path.join(c.home, "skills", "cat", "mine")), true, "non-empty parent kept");
    assert.equal((await readdir(path.join(c.state, "history", "skills", "cat", "mine", "scripts"))).length, 1);
    const m = (await (await req(c, "GET", "/manifest")).json()) as { tombstones: Record<string, { sha256: string }> };
    assert.equal(m.tombstones[p]!.sha256, cur);
    // Repeating the same delete is idempotent; re-creating clears the tombstone.
    assert.equal((await req(c, "DELETE", q(p), { headers: { "if-match": cur } })).status, 200);
    await req(c, "PUT", q(p), { body: "back", headers: { "if-match": "absent" } });
    const m2 = (await (await req(c, "GET", "/manifest")).json()) as { tombstones: object };
    assert.deepEqual(m2.tombstones, {});
  });

  test("tombstones expire after 30 days", async () => {
    const st = new HubState(c.s, () => c.now.t);
    await st.addTombstone("skills/x/SKILL.md", "a".repeat(64));
    c.now.t += 31 * 24 * 3600 * 1000;
    assert.deepEqual(await st.tombstones(), {});
  });

  test("memory PUT: canonical, within the hub's limits, written 0600 under the lock with history", async () => {
    const p = "memories/MEMORY.md";
    const abs = path.join(c.home, p);
    const cur = sha256(await readFile(abs));
    const next = serializeEntries(["first", "second", "third"]);
    const r = await req(c, "PUT", q(p), { body: next, headers: { "if-match": cur } });
    assert.equal(r.status, 200, await r.clone().text());
    assert.ok((await readFile(abs)).equals(next));
    assert.equal((await stat(abs)).mode & 0o777, 0o600);
    assert.equal((await readdir(path.join(c.state, "history", "memories"))).length, 1);
    assert.deepEqual((await readdir(path.join(c.home, "memories"))).filter((f) => f.startsWith(".hsync_")), []);
  });

  test("memory PUT refused: non-canonical 422, over limit 422, stale 409, delete 400", async () => {
    const p = "memories/USER.md";
    const cur = sha256(await readFile(path.join(c.home, p)));
    const h = { "if-match": cur };
    assert.equal((await req(c, "PUT", q(p), { body: "a\n§\nb\n", headers: h })).status, 422);
    const over = await req(c, "PUT", q(p), { body: serializeEntries(["x".repeat(40), "y".repeat(40)]), headers: h });
    assert.equal(over.status, 422);
    assert.deepEqual(await over.json(), { error: "memory body over the hub's char limit", chars: 83, limit: 60 });
    assert.equal((await req(c, "PUT", q(p), { body: serializeEntries(["u2"]), headers: { "if-match": sha256(Buffer.from("x")) } })).status, 409);
    assert.equal((await req(c, "DELETE", q(p), { headers: h })).status, 400);
  });

  test("memory PUT while something else holds Hermes's lock: 503 after the lock timeout, file untouched", async () => {
    await stop(c);
    c = await start({ lockTimeoutMs: 600 });
    const p = "memories/MEMORY.md";
    const abs = path.join(c.home, p);
    const before = await readFile(abs);
    const holder = spawn("python3", ["-I", "-c",
      "import fcntl,os,sys,time\nfd=os.open(sys.argv[1]+'.lock',os.O_RDWR|os.O_CREAT,0o600)\nfcntl.flock(fd,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(5)",
      abs], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((r) => holder.stdout.once("data", () => r()));
    const r = await req(c, "PUT", q(p), { body: serializeEntries(["z"]), headers: { "if-match": sha256(before) } });
    holder.kill();
    assert.equal(r.status, 503);
    assert.ok((await readFile(abs)).equals(before));
  });
});

describe("hub status and NEEDS_ATTENTION", () => {
  let c: Ctx;
  before(async () => (c = await start()));
  after(async () => stop(c));
  const put = (body: unknown) => req(c, "PUT", "/status", { body: JSON.stringify(body), headers: { "content-type": "application/json" } });

  test("validates the body", async () => {
    assert.equal((await put({ host: "mac" })).status, 400);
    assert.equal((await put({ host: "../x", conflicts: 0, overLimit: 0, lastSync: null, lastError: null })).status, 400);
    assert.equal((await put({ host: "mac", conflicts: -1, overLimit: 0, lastSync: null, lastError: null })).status, 400);
    assert.equal((await req(c, "PUT", "/status", { body: "not json" })).status, 400);
  });

  test("conflicts on a client raise NEEDS_ATTENTION; clearing them removes it; union has per-host entries", async () => {
    const st = new HubState(c.s, () => c.now.t);
    await st.heartbeat();
    const t = new Date(c.now.t).toISOString();
    assert.equal((await put({ host: "macbook", conflicts: 2, overLimit: 1, lastSync: t, lastError: null })).status, 204);
    assert.equal(existsSync(c.s.needsAttentionPath), true);
    assert.equal(await readFile(c.s.needsAttentionPath, "utf8"), "macbook: conflicts=2 overLimit=1\n");
    const u = await st.union();
    assert.equal(u.conflicts, 2);
    assert.equal(u.overLimit, 1);
    assert.equal(u.lastSync, t);
    assert.equal(u.lastError, null);
    assert.deepEqual(Object.keys(u.hosts).sort(), ["macbook", "pelle-test"]);
    assert.equal(u.hosts["pelle-test"]!.role, "hub");
    assert.equal((await put({ host: "macbook", conflicts: 0, overLimit: 0, lastSync: t, lastError: null })).status, 204);
    assert.equal(existsSync(c.s.needsAttentionPath), false);
  });

  test("hub's own conflicts count too", async () => {
    const st = new HubState(c.s, () => c.now.t);
    await mkdir(path.join(c.s.conflictsDir, "skills", "a"), { recursive: true });
    await writeFile(path.join(c.s.conflictsDir, "skills", "a", "SKILL.md.conflict-mac-1"), "x");
    assert.equal(await st.refreshNeedsAttention(), true);
    assert.equal((await st.union()).hosts["pelle-test"]!.conflicts, 1);
    await rm(c.s.conflictsDir, { recursive: true });
    assert.equal(await st.refreshNeedsAttention(), false);
  });

  test("a client unseen for more than 24 h is reported stale; a dead hub says so", async () => {
    const st = new HubState(c.s, () => c.now.t);
    await st.heartbeat();
    await put({ host: "macbook", conflicts: 0, overLimit: 0, lastSync: new Date(c.now.t).toISOString(), lastError: null });
    c.now.t += STALE_CLIENT_MS + 1000;
    const u = await st.union();
    assert.equal(u.hosts.macbook!.lastError, "stale");
    assert.equal(u.hosts["pelle-test"]!.lastError, "hub not running");
    assert.match(u.lastError!, /macbook: stale/);
  });
});

describe("network policy", () => {
  test("tailnet address ranges", () => {
    for (const ip of ["100.64.0.1", "100.101.102.103", "100.127.255.255", "::ffff:100.100.1.1", "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ab12::5"]) {
      assert.equal(isTailnetAddress(ip), true, ip);
    }
    for (const ip of ["100.63.255.255", "100.128.0.0", "127.0.0.1", "::1", "192.168.1.20", "10.0.0.1", "fd7a:115c:a1e1::1", "::ffff:192.168.1.1", "garbage"]) {
      assert.equal(isTailnetAddress(ip), false, ip);
    }
  });

  test("bind: never a wildcard; auto-detects the single Tailscale IPv4", () => {
    for (const w of ["0.0.0.0", "::", "", "*"]) assert.throws(() => resolveBindAddress(w), BindError);
    assert.throws(() => resolveBindAddress("192.168.1.5"), BindError);
    assert.equal(resolveBindAddress("100.100.1.1"), "100.100.1.1");
    assert.equal(resolveBindAddress("127.0.0.1"), "127.0.0.1");
    const iface = (address: string) => ({ address, netmask: "", family: "IPv4" as const, mac: "", internal: false, cidr: null });
    assert.equal(resolveBindAddress(undefined, { en0: [iface("192.168.1.5")], tailscale0: [iface("100.90.1.2")] }), "100.90.1.2");
    assert.throws(() => resolveBindAddress(undefined, { en0: [iface("192.168.1.5")] }), /no Tailscale IPv4/);
    assert.throws(() => resolveBindAddress(undefined, { a: [iface("100.90.1.2")], b: [iface("100.90.1.3")] }), /several/);
  });

  test("whois JSON parsing and identity policy", () => {
    const sample = JSON.stringify({
      Node: { Name: "macbook.tail1234.ts.net.", ComputedName: "macbook", Hostinfo: { Hostname: "Milians-MacBook" } },
      UserProfile: { ID: 1, LoginName: "Owner@Example.com", DisplayName: "O" },
    });
    const id = parseWhoisJson(sample)!;
    assert.deepEqual(id, { loginName: "Owner@Example.com", nodeName: "macbook.tail1234.ts.net", hostName: "macbook" });
    assert.equal(identityAllowed(id, { allowedTailnetLogin: LOGIN }), true);
    assert.equal(identityAllowed(id, { allowedTailnetLogin: "other@example.com" }), false);
    assert.equal(identityAllowed(id, { allowedTailnetLogin: LOGIN, allowedNodes: ["macbook"] }), true);
    assert.equal(identityAllowed(id, { allowedTailnetLogin: LOGIN, allowedNodes: ["macbook.tail1234.ts.net."] }), true);
    assert.equal(identityAllowed(id, { allowedTailnetLogin: LOGIN, allowedNodes: ["pelle"] }), false);
    assert.equal(identityAllowed(id, { allowedTailnetLogin: "" }), false);
    assert.equal(identityAllowed(null, { allowedTailnetLogin: LOGIN }), false);
    for (const bad of ["", "{", "null", "[]", JSON.stringify({ Node: { Name: "x" } }), JSON.stringify({ UserProfile: { LoginName: "a" } }),
      JSON.stringify({ Node: { Name: "x" }, UserProfile: { LoginName: 5 } })]) {
      assert.equal(parseWhoisJson(bad), null, bad);
    }
  });

  test("whois cache keeps positives briefly and never caches failures", async () => {
    const inner = new FakeWhois();
    const t = { now: 0 };
    const w = new CachedWhois(inner, 1000, () => t.now);
    await w.lookup("100.1.1.1");
    await w.lookup("100.1.1.1");
    assert.equal(inner.calls, 1);
    t.now = 1500;
    inner.answer = "throw";
    assert.equal(await w.lookup("100.1.1.1"), null);
    assert.equal(await w.lookup("100.1.1.1"), null);
    assert.equal(inner.calls, 3);
  });

  test("config.yaml limits: nested keys and other sections are ignored", () => {
    assert.deepEqual(parseMemoryLimits("memory:\n  memory_char_limit: 3000\n  user_char_limit: 999\n"), { memory: 3000, user: 999 });
    assert.deepEqual(parseMemoryLimits("other:\n  memory_char_limit: 1\nmemory:\n  nested:\n    user_char_limit: 1\n"), { memory: 2200, user: 1375 });
    assert.deepEqual(parseMemoryLimits("memory:\n  # comment\n  memory_char_limit: 2500 # inline\n"), { memory: 2500, user: 1375 });
    assert.deepEqual(parseMemoryLimits(""), { memory: 2200, user: 1375 });
  });
});

