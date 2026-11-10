import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { FirstSyncRequired, type CycleResult } from "../src/client/cycle.js";
import { ClientDaemon, tcpProbe, type Clock } from "../src/client/daemon.js";
import { HubUnreachableError } from "../src/client/hub.js";
import { isRelevantEvent } from "../src/client/watch.js";
import { BindError, listenWithRetry } from "../src/hub/net.js";
import { validateStatus } from "../src/hub/state.js";
import { launchdPlist, serviceFile, systemdUnit, type ServiceSpec } from "../src/service.js";

class FakeClock implements Clock {
  t = 1_000_000;
  private timers: Array<{ id: number; at: number; fn: () => void; every?: number }> = [];
  private seq = 0;
  now() {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  }
  clearTimeout(id: unknown) {
    this.timers = this.timers.filter((x) => x.id !== id);
  }
  setInterval(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + ms, fn, every: ms });
    return id;
  }
  clearInterval(id: unknown) {
    this.clearTimeout(id);
  }
  /** Advance time, firing due timers in order and letting async work settle after each. */
  async advance(ms: number) {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.t = due.at;
      if (due.every) due.at += due.every;
      else this.timers = this.timers.filter((x) => x !== due);
      due.fn();
      await settle();
    }
    this.t = target;
    await settle();
  }
  /** Jump the wall clock without firing timers (the machine slept). */
  sleep(ms: number) {
    this.t += ms;
    for (const x of this.timers) if (x.every) x.at = Math.max(x.at, this.t - x.every + 1); // timers resume after wake
  }
}

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

const ok = (skipped: Array<{ path: string; why: string }> = []): CycleResult => ({
  firstSync: false, dryRun: false, counts: {}, changes: 0, conflicts: [], info: [], skipped,
  excluded: { localDot: 0, hubDot: 0 }, baseSaved: true, memory: [],
});

function harness() {
  const clock = new FakeClock();
  const lines: string[] = [];
  const reports: Array<Record<string, unknown>> = [];
  const h = {
    clock, lines, reports,
    hubUp: true,
    cycles: 0,
    cycleImpl: null as null | (() => Promise<CycleResult>),
    daemon: null as unknown as ClientDaemon,
  };
  h.daemon = new ClientDaemon({
    clock,
    cycle: async () => {
      h.cycles++;
      if (h.cycleImpl) return h.cycleImpl();
      if (!h.hubUp) throw new HubUnreachableError("hub unreachable: ECONNREFUSED");
      return ok();
    },
    probe: async () => h.hubUp,
    report: async (p) => void reports.push(p),
    log: {
      info: async (e, f) => void lines.push(`INFO ${e} ${JSON.stringify(f ?? {})}`),
      warn: async (e, f) => void lines.push(`WARN ${e} ${JSON.stringify(f ?? {})}`),
    },
  });
  return h;
}

describe("client daemon scheduling", () => {
  test("startup runs a cycle; then one every 60 s", async () => {
    const h = harness();
    h.daemon.start();
    await settle();
    assert.equal(h.cycles, 1);
    await h.clock.advance(60_000);
    assert.equal(h.cycles, 2);
    await h.clock.advance(120_000);
    assert.equal(h.cycles, 4);
    await h.daemon.stop();
  });

  test("hub unreachable: backoff 5 s, 30 s, 5 min, one log line per step, then quiet", async () => {
    const h = harness();
    h.hubUp = false;
    h.daemon.start();
    await settle();
    const warns = () => h.lines.filter((l) => l.startsWith("WARN hub-unreachable"));
    assert.equal(warns().length, 1);
    assert.match(warns()[0]!, /"attempt":1,"retryIn":"5s"/);
    await h.clock.advance(5_000);
    assert.match(warns()[1]!, /"attempt":2,"retryIn":"30s"/);
    await h.clock.advance(30_000);
    assert.match(warns()[2]!, /"attempt":3,"retryIn":"300s"/);
    const cyclesAt3 = h.cycles;
    await h.clock.advance(300_000);
    assert.equal(h.cycles, cyclesAt3 + 1, "retried once more at the 5 min step");
    await h.clock.advance(300_000);
    assert.equal(warns().length, 3, "no further lines while it stays down");
    assert.deepEqual(h.reports.at(-1), { lastError: "hub unreachable", hubReachable: false });
    await h.daemon.stop();
  });

  test("recovery within 60 s of the hub returning, even deep in the 5 min step, with one quiet line", async () => {
    const h = harness();
    h.hubUp = false;
    h.daemon.start();
    await settle();
    await h.clock.advance(5_000 + 30_000 + 10_000); // now waiting out a 5 min step
    const before = h.cycles;
    h.hubUp = true;
    const back = h.clock.now();
    for (let i = 0; i < 60 && h.cycles === before; i++) await h.clock.advance(1_000);
    assert.equal(h.cycles, before + 1);
    assert.ok(h.clock.now() - back <= 60_000, `recovered after ${(h.clock.now() - back) / 1000}s`);
    assert.equal(h.lines.filter((l) => l.startsWith("INFO hub-reachable")).length, 1);
    assert.deepEqual(h.reports.at(-1)!.hubReachable, true);
    // Back to the normal rhythm: no stray retry from the cancelled 5 min timer.
    const c = h.cycles;
    await h.clock.advance(300_000);
    assert.equal(h.cycles, c + 5);
    await h.daemon.stop();
  });

  test("filesystem events are debounced to one cycle 5 s after the last event", async () => {
    const h = harness();
    h.daemon.start();
    await settle();
    const c = h.cycles;
    h.daemon.fsEvent();
    await h.clock.advance(3_000);
    h.daemon.fsEvent();
    await h.clock.advance(3_000);
    h.daemon.fsEvent();
    await h.clock.advance(4_900);
    assert.equal(h.cycles, c);
    await h.clock.advance(200);
    assert.equal(h.cycles, c + 1);
    await h.daemon.stop();
  });

  test("filesystem events while the hub is down do not hammer it", async () => {
    const h = harness();
    h.hubUp = false;
    h.daemon.start();
    await settle();
    await h.clock.advance(5_000 + 30_000 + 1_000);
    const c = h.cycles;
    for (let i = 0; i < 5; i++) {
      h.daemon.fsEvent();
      await h.clock.advance(6_000);
    }
    assert.equal(h.cycles, c);
    await h.daemon.stop();
  });

  test("wake from sleep (timer drift) runs a cycle at once", async () => {
    const h = harness();
    h.daemon.start();
    await settle();
    await h.clock.advance(10_000);
    const c = h.cycles;
    h.clock.sleep(3 * 3600 * 1000);
    await h.clock.advance(10_000);
    assert.ok(h.lines.some((l) => l.startsWith("INFO wake")));
    assert.ok(h.cycles > c);
    await h.daemon.stop();
  });

  test("a cycle that skipped a busy file gets a follow-up 3 s later, at most 3 in a row", async () => {
    const h = harness();
    h.cycleImpl = async () => ok([{ path: "memories/MEMORY.md", why: "busy (modified < 2 s ago)" }]);
    h.daemon.start();
    await settle();
    await h.clock.advance(3_000);
    await h.clock.advance(3_000);
    await h.clock.advance(3_000);
    assert.equal(h.cycles, 4);
    await h.clock.advance(10_000);
    assert.equal(h.cycles, 4, "then the 60 s tick takes over");
    await h.daemon.stop();
  });

  test("a permanent skip (e.g. a refused symlink) does not cause follow-ups", async () => {
    const h = harness();
    h.cycleImpl = async () => ok([{ path: "skills/x", why: "refused: symlink on path" }]);
    h.daemon.start();
    await settle();
    await h.clock.advance(30_000);
    assert.equal(h.cycles, 1);
    await h.daemon.stop();
  });

  test("first sync required: said once, no backoff storm", async () => {
    const h = harness();
    h.cycleImpl = async () => {
      throw new FirstSyncRequired("no base snapshot yet");
    };
    h.daemon.start();
    await settle();
    await h.clock.advance(180_000);
    assert.equal(h.lines.filter((l) => l.includes("blocked")).length, 1);
    assert.equal(h.cycles, 4);
    await h.daemon.stop();
  });

  test("triggers during a running cycle coalesce into exactly one more", async () => {
    const h = harness();
    let release!: () => void;
    let first = true;
    h.cycleImpl = () =>
      first
        ? ((first = false), new Promise<CycleResult>((r) => (release = () => r(ok()))))
        : Promise.resolve(ok());
    h.daemon.start();
    await settle();
    h.daemon.fsEvent();
    await h.clock.advance(5_000);
    h.daemon.fsEvent();
    await h.clock.advance(5_000);
    assert.equal(h.cycles, 1);
    release();
    await settle();
    assert.equal(h.cycles, 2);
    await h.daemon.stop();
  });
});

describe("tcp probe", () => {
  test("true when something listens, false when not", async () => {
    const srv = http.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    assert.equal(await tcpProbe(`http://127.0.0.1:${port}`)(), true);
    await new Promise<void>((r) => srv.close(() => r()));
    assert.equal(await tcpProbe(`http://127.0.0.1:${port}`, 1000)(), false);
  });
});

describe("hub bind retry", () => {
  const log = () => {
    const lines: string[] = [];
    return { lines, info: async (e: string) => void lines.push(`INFO ${e}`), warn: async (e: string) => void lines.push(`WARN ${e}`) };
  };

  test("port still held by a previous instance: waits, then binds; one line each", async () => {
    const holder = http.createServer();
    await new Promise<void>((r) => holder.listen(0, "127.0.0.1", r));
    const port = (holder.address() as AddressInfo).port;
    setTimeout(() => holder.close(), 350);
    const l = log();
    const srv = http.createServer();
    const r = await listenWithRetry(srv, "127.0.0.1", port, l, { retryMs: 100 });
    assert.equal(r.port, port);
    assert.deepEqual(l.lines, ["WARN waiting-to-bind", "INFO bound"]);
    await new Promise<void>((res) => srv.close(() => res()));
  });

  test("no Tailscale address yet: waits; an address that is not assignable yet is retried too", async () => {
    const l = log();
    let calls = 0;
    const iface = (address: string) => ({ address, netmask: "", family: "IPv4" as const, mac: "", internal: false, cidr: null });
    // Looks 1-2: no Tailscale address. Look 3+: one appears, but it is not on this machine, so
    // listen() fails with EADDRNOTAVAIL, which is also retried. Stop after the fourth look.
    await assert.rejects(
      listenWithRetry(http.createServer(), undefined, 0, l, {
        retryMs: 20,
        ifaces: () => (++calls < 3 ? { en0: [iface("192.168.1.2")] } : { utun1: [iface("100.99.98.97")] }),
        shouldStop: () => calls >= 4,
      }),
      /stopped while waiting to bind/,
    );
    assert.equal(calls, 4);
    assert.deepEqual(l.lines, ["WARN waiting-to-bind"], "one line, however long it waits");
  });

  test("configuration mistakes fail at once", async () => {
    await assert.rejects(listenWithRetry(http.createServer(), "0.0.0.0", 0, log()), BindError);
    await assert.rejects(listenWithRetry(http.createServer(), "192.168.1.5", 0, log()), BindError);
  });
});

describe("service files", () => {
  const spec = (over: Partial<ServiceSpec> = {}): ServiceSpec => ({
    role: "hub", node: "/usr/bin/node", cli: "/home/milian/hermes-sync/dist/src/cli.js",
    stateDir: "/home/milian/.hermes-sync", explicitStateDir: false, home: "/home/milian", ...over,
  });

  test("systemd hub unit: after tailscaled, restart on failure, logs to files not journald", () => {
    const u = systemdUnit(spec());
    assert.match(u, /^After=tailscaled\.service network-online\.target$/m);
    assert.match(u, /^ExecStart=\/usr\/bin\/node \/home\/milian\/hermes-sync\/dist\/src\/cli\.js serve --service$/m);
    assert.match(u, /^Restart=on-failure$/m);
    assert.match(u, /^RestartSec=10$/m);
    assert.match(u, /^StartLimitIntervalSec=0$/m);
    assert.match(u, /^StandardOutput=null$/m);
    assert.match(u, /^StandardError=append:\/home\/milian\/\.hermes-sync\/service\.err$/m);
    assert.doesNotMatch(u, /^Standard(Output|Error)=journal/m);
    assert.match(u, /^WantedBy=default\.target$/m);
  });

  test("systemd quoting of odd paths and an explicit state dir", () => {
    const u = systemdUnit(spec({ cli: "/home/m/my repo/cli.js", stateDir: "/home/m/scratch 100%", explicitStateDir: true }));
    assert.match(u, /^ExecStart=\/usr\/bin\/node "\/home\/m\/my repo\/cli\.js" serve --service --state-dir "\/home\/m\/scratch 100%%"$/m);
  });

  test("launchd client plist: runs at load, restarts on failure only, logs to files, valid XML", async () => {
    const p = launchdPlist(spec({ role: "client", home: "/Users/m", stateDir: "/Users/m/.hermes-sync", cli: "/Users/m/a&b/cli.js" }), "local.hsync.client");
    assert.match(p, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(p, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    assert.match(p, /<string>client<\/string>\s*<string>--service<\/string>/);
    assert.match(p, /\/Users\/m\/a&amp;b\/cli\.js/);
    assert.match(p, /<key>StandardErrorPath<\/key>\s*<string>\/Users\/m\/\.hermes-sync\/service\.err<\/string>/);
    const lint = spawnSync("plutil", ["-v"], { stdio: "ignore" });
    if (!lint.error) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "hsync-plist-"));
      await writeFile(path.join(dir, "x.plist"), p);
      const r = spawnSync("plutil", ["-lint", path.join(dir, "x.plist")], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("paths and printed commands; nothing is started", () => {
    const linux = serviceFile(spec(), "linux", 1000);
    assert.equal(linux.path, "/home/milian/.config/systemd/user/hsync-hub.service");
    assert.deepEqual(linux.commands.slice(0, 2), ["systemctl --user daemon-reload", "systemctl --user enable --now hsync-hub.service"]);
    const mac = serviceFile(spec({ role: "client", home: "/Users/m", stateDir: "/Users/m/.hermes-sync" }), "darwin", 501);
    assert.equal(mac.path, "/Users/m/Library/LaunchAgents/local.hsync.client.plist");
    assert.equal(mac.commands[0], "launchctl bootstrap gui/501 /Users/m/Library/LaunchAgents/local.hsync.client.plist");
    assert.equal(mac.uninstall[0], "launchctl bootout gui/501/local.hsync.client");
  });
});

describe("watch filter", () => {
  test("only events the allowlist would sync count", () => {
    assert.equal(isRelevantEvent("memories", "MEMORY.md"), true);
    assert.equal(isRelevantEvent("memories", "MEMORY.md.lock"), false);
    assert.equal(isRelevantEvent("memories", ".mem_abc123"), false);
    assert.equal(isRelevantEvent("memories", ".hsync_MEMORY.md.abcd"), false);
    assert.equal(isRelevantEvent("skills", "cat/x/SKILL.md"), true);
    assert.equal(isRelevantEvent("skills", "cat/x"), true, "a skill dir appearing");
    assert.equal(isRelevantEvent("skills", ".usage.json"), false);
    assert.equal(isRelevantEvent("skills", ".locks/abc.lock"), false);
    assert.equal(isRelevantEvent("skills", "cat/x/__pycache__/m.pyc"), false);
    assert.equal(isRelevantEvent("skills", null), true);
  });
});

describe("status fields", () => {
  test("lastCycleAt and hubReachable are optional additions; the five stable fields are unchanged", () => {
    const base = { host: "mac", conflicts: 0, overLimit: 0, lastSync: null, lastError: null };
    assert.deepEqual(validateStatus(base), base);
    assert.deepEqual(validateStatus({ ...base, lastCycleAt: "2026-11-10T12:00:00Z", hubReachable: false }), {
      ...base, lastCycleAt: "2026-11-10T12:00:00Z", hubReachable: false,
    });
    assert.equal(validateStatus({ ...base, hubReachable: "no" }), "hubReachable must be a boolean");
  });
});
