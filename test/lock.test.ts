import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { serializeEntries } from "../src/memory/format.js";
import { openMemoryLock, PythonMissingError } from "../src/memory/lock.js";
import { findHermes, HERMES_SKIP, spawnHermesPy } from "./hermes-runtime.js";

/** Hold flock(LOCK_EX) on `<target>.lock` with plain python for `seconds` (prints "held" once locked). */
function holdPlainLock(target: string, seconds: number) {
  const child = spawn("python3", ["-I", "-c", `
import fcntl, os, sys, time
fd = os.open(sys.argv[1] + ".lock", os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
print("held", flush=True)
time.sleep(float(sys.argv[2]))
`, target, String(seconds)], { stdio: ["ignore", "pipe", "inherit"] });
  const held = new Promise<void>((r) => child.stdout.once("data", () => r()));
  const done = new Promise<void>((r) => child.once("close", () => r()));
  return { held, done, kill: () => child.kill() };
}

describe("memory lock helper", () => {
  let dir: string;
  let target: string;
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hsync-lock-"));
    target = path.join(dir, "MEMORY.md");
  });
  beforeEach(async () => {
    for (const f of await readdir(dir)) await rm(path.join(dir, f), { force: true });
  });
  after(async () => rm(dir, { recursive: true, force: true }));

  test("runs under the system python3 (3.9 compatibility on the Mac)", async () => {
    const v = await new Promise<string>((r) => {
      const c = spawn("python3", ["-c", "import sys; print('%d.%d' % sys.version_info[:2])"]);
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => r(o.trim()));
    });
    assert.match(v, /^3\.\d+$/);
    const r = await openMemoryLock(target);
    assert.ok(r.ok);
    await r.session.abort();
  });

  test("absent file: commit creates it with mode 0600 and the lock file 0600", async () => {
    const r = await openMemoryLock(target);
    assert.ok(r.ok);
    assert.equal(r.session.exists, false);
    assert.equal(r.session.sha256, "absent");
    assert.deepEqual(await r.session.commit(serializeEntries(["A", "B"])), { ok: true });
    assert.equal(await readFile(target, "utf8"), "A\n§\nB");
    assert.equal((await stat(target)).mode & 0o777, 0o600);
    assert.equal((await stat(target + ".lock")).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(dir)).sort(), ["MEMORY.md", "MEMORY.md.lock"]);
  });

  test("reads current bytes under the lock; abort leaves the file untouched", async () => {
    const bytes = Buffer.from("X\n§\nY ünï 😀");
    await writeFile(target, bytes, { mode: 0o600 });
    const r = await openMemoryLock(target);
    assert.ok(r.ok);
    assert.equal(r.session.exists, true);
    assert.ok(r.session.content.equals(bytes));
    await r.session.abort();
    assert.ok((await readFile(target)).equals(bytes));
  });

  test("existing 0644 file is rewritten as 0600", async () => {
    await writeFile(target, "A", { mode: 0o644 });
    const r = await openMemoryLock(target);
    assert.ok(r.ok);
    assert.deepEqual(await r.session.commit(Buffer.from("B")), { ok: true });
    assert.equal((await stat(target)).mode & 0o777, 0o600);
  });

  test("a write that bypassed the lock is detected: sha-mismatch, nothing written, no temp left", async () => {
    await writeFile(target, "A");
    const r = await openMemoryLock(target);
    assert.ok(r.ok);
    await writeFile(target, "edited by hand without the lock");
    assert.deepEqual(await r.session.commit(Buffer.from("merged")), { ok: false, reason: "sha-mismatch" });
    assert.equal(await readFile(target, "utf8"), "edited by hand without the lock");
    assert.deepEqual((await readdir(dir)).sort(), ["MEMORY.md", "MEMORY.md.lock"]);
  });

  test("blocks while another process holds the lock, then proceeds", async () => {
    await writeFile(target, "A");
    const h = holdPlainLock(target, 1.2);
    await h.held;
    const t0 = Date.now();
    const r = await openMemoryLock(target);
    const waited = Date.now() - t0;
    assert.ok(r.ok);
    assert.ok(waited >= 900, `waited only ${waited} ms`);
    await r.session.abort();
    await h.done;
  });

  test("lock timeout aborts quietly", async () => {
    await writeFile(target, "A");
    const h = holdPlainLock(target, 10);
    await h.held;
    const t0 = Date.now();
    const r = await openMemoryLock(target, { lockTimeoutMs: 800 });
    const waited = Date.now() - t0;
    h.kill();
    await h.done;
    assert.deepEqual(r, { ok: false, reason: "lock-timeout" });
    assert.ok(waited >= 700 && waited < 3000, `waited ${waited} ms`);
    assert.equal(await readFile(target, "utf8"), "A");
  });

  test("a stalled caller cannot hold the lock past the command timeout", async () => {
    await writeFile(target, "A");
    const r = await openMemoryLock(target, { commandTimeoutMs: 500 });
    assert.ok(r.ok);
    await new Promise((res) => setTimeout(res, 900));
    // The helper has given up and released the lock: another locker gets it at once.
    const r2 = await openMemoryLock(target, { lockTimeoutMs: 200 });
    assert.ok(r2.ok);
    await r2.session.abort();
    assert.deepEqual(await r.session.commit(Buffer.from("late")), { ok: false, reason: "command-timeout" });
    assert.equal(await readFile(target, "utf8"), "A");
    assert.deepEqual((await readdir(dir)).sort(), ["MEMORY.md", "MEMORY.md.lock"]);
  });

  test("paths with spaces work", async () => {
    const d2 = path.join(dir, "with space");
    await mkdir(d2);
    const t2 = path.join(d2, "USER.md");
    const r = await openMemoryLock(t2);
    assert.ok(r.ok);
    assert.deepEqual(await r.session.commit(Buffer.from("U")), { ok: true });
    assert.equal(await readFile(t2, "utf8"), "U");
    await rm(d2, { recursive: true, force: true });
  });

  test("missing python3 gives a clear error", async () => {
    await assert.rejects(openMemoryLock(target, { python: "/nonexistent/python3" }), PythonMissingError);
  });
});

describe("interop with Hermes's own MemoryStore", () => {
  const rt = findHermes();
  const skip = rt ? false : HERMES_SKIP;
  let memDir: string;
  let target: string;
  before(async () => {
    if (!rt) return;
    memDir = path.join(rt.home, "memories");
    target = path.join(memDir, "MEMORY.md");
  });
  beforeEach(async () => {
    if (!rt) return;
    await rm(memDir, { recursive: true, force: true });
    await mkdir(memDir, { recursive: true });
  });

  const HOLD = `
from pathlib import Path
from tools.memory_tool_store import MemoryStore
import time
p = Path(sys.argv[1])
with MemoryStore._file_lock(p):
    say("held")
    time.sleep(float(sys.argv[2]))
say("released")
`;

  test("helper blocks while MemoryStore._file_lock is held, then proceeds", { skip }, async () => {
    await writeFile(target, "A");
    const h = spawnHermesPy(rt!, HOLD, [target, "2"]);
    assert.equal(await h.next(), "held");
    const t0 = Date.now();
    const r = await openMemoryLock(target);
    const waited = Date.now() - t0;
    assert.ok(r.ok);
    assert.ok(waited >= 1500, `helper did not block: waited ${waited} ms`);
    await r.session.abort();
    await h.exit;
  });

  test("helper aborts after the default 5 s when Hermes holds the lock longer", { skip }, async () => {
    await writeFile(target, "A");
    const h = spawnHermesPy(rt!, HOLD, [target, "9"]);
    assert.equal(await h.next(), "held");
    const t0 = Date.now();
    const r = await openMemoryLock(target);
    const waited = Date.now() - t0;
    assert.deepEqual(r, { ok: false, reason: "lock-timeout" });
    assert.ok(waited >= 4800 && waited < 7000, `waited ${waited} ms`);
    assert.equal(await readFile(target, "utf8"), "A");
    h.child.kill();
    await h.exit;
  });

  test("MemoryStore.add blocks while the helper holds the lock and then sees our write", { skip }, async () => {
    await writeFile(target, serializeEntries(["base entry"]), { mode: 0o600 });
    const r = await openMemoryLock(target);
    assert.ok(r.ok);
    const h = spawnHermesPy(rt!, `
import time
from tools.memory_tool_store import MemoryStore
store = MemoryStore()
say("calling")
t0 = time.monotonic()
res = store.add("memory", "entry added by hermes")
say({"elapsed": time.monotonic() - t0, "success": res.get("success"), "error": res.get("error")})
`);
    assert.equal(await h.next(), "calling");
    await new Promise((res) => setTimeout(res, 1500));
    assert.deepEqual(await r.session.commit(serializeEntries(["base entry", "entry merged by hsync"])), { ok: true });
    const result = await h.next<{ elapsed: number; success: boolean; error: string | null }>();
    await h.exit;
    assert.equal(result.success, true, String(result.error));
    assert.ok(result.elapsed >= 1.0, `Hermes did not block: ${result.elapsed}s`);
    assert.equal(
      await readFile(target, "utf8"),
      "base entry\n§\nentry merged by hsync\n§\nentry added by hermes",
      "Hermes must re-read our committed file under the lock, not overwrite it",
    );
  });
});
