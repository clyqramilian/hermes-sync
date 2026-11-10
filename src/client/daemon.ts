// `hsync client`: when to run cycles (SPEC §4.4, §4.5).
//
// Triggers: startup; filesystem events under memories/ and skills/ (debounced 5 s); every 60 s;
// wake from sleep (a 10 s timer that suddenly sees a much larger gap means the machine slept).
//
// Hub unreachable: retries back off 5 s, 30 s, 5 min (staying at 5 min), one log line per step,
// never louder. Independently, every 60 s tick and every wake sends a silent TCP probe to the hub;
// the moment it connects, the backoff resets and a cycle runs, so recovery takes at most ~60 s.
//
// Write-in-progress: cycles defer files modified < 2 s ago and memory files whose Hermes lock is
// held. When a cycle skipped something for such a reason, a follow-up runs 3 s later (at most a
// few in a row; after that the 60 s tick takes over).
import { connect } from "node:net";
import type { Logger } from "../log.js";
import { CycleBusy, FirstSyncRequired, type CycleResult } from "./cycle.js";
import { HubUnreachableError } from "./hub.js";

export type Timer = unknown;
export type Clock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): Timer;
  clearTimeout(t: Timer): void;
  setInterval(fn: () => void, ms: number): Timer;
  clearInterval(t: Timer): void;
};

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t as NodeJS.Timeout),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t as NodeJS.Timeout),
};

export type DaemonOptions = {
  cycle: () => Promise<CycleResult>;
  /** Cheap reachability check (TCP connect). */
  probe: () => Promise<boolean>;
  /** Persist status fields (status.json + best-effort PUT /status). */
  report: (patch: { lastError?: string | null; hubReachable?: boolean; lastCycleAt?: string }) => Promise<void>;
  log: Logger;
  clock?: Clock;
  backoffMs?: number[];
  intervalMs?: number;
  debounceMs?: number;
  wakeCheckMs?: number;
  wakeSlackMs?: number;
  followUpMs?: number;
  maxFollowUps?: number;
};

const RETRYABLE_SKIP = /busy|changed|vanished|hub 409|hub 503/;

export class ClientDaemon {
  private readonly clock: Clock;
  private readonly steps: number[];
  private readonly intervalMs: number;
  private readonly debounceMs: number;
  private readonly wakeCheckMs: number;
  private readonly wakeSlackMs: number;
  private readonly followUpMs: number;
  private readonly maxFollowUps: number;

  private running = false;
  private again = false;
  private stopped = false;
  private failures = 0;
  private followUps = 0;
  private blockedMessage: string | null = null;
  private lastErrorMessage: string | null = null;
  private retryTimer: Timer | null = null;
  private debounceTimer: Timer | null = null;
  private interval: Timer | null = null;
  private wakeTimer: Timer | null = null;
  private lastWakeTick = 0;
  private idle: Promise<void> = Promise.resolve();

  constructor(private readonly o: DaemonOptions) {
    this.clock = o.clock ?? realClock;
    this.steps = o.backoffMs ?? [5_000, 30_000, 300_000];
    this.intervalMs = o.intervalMs ?? 60_000;
    this.debounceMs = o.debounceMs ?? 5_000;
    this.wakeCheckMs = o.wakeCheckMs ?? 10_000;
    this.wakeSlackMs = o.wakeSlackMs ?? 30_000;
    this.followUpMs = o.followUpMs ?? 3_000;
    this.maxFollowUps = o.maxFollowUps ?? 3;
  }

  get hubDown(): boolean {
    return this.failures > 0;
  }

  start(): void {
    this.interval = this.clock.setInterval(() => void this.tick("interval"), this.intervalMs);
    this.lastWakeTick = this.clock.now();
    this.wakeTimer = this.clock.setInterval(() => this.wakeCheck(), this.wakeCheckMs);
    this.trigger("startup");
  }

  /** A relevant file changed: run a cycle once things have been quiet for the debounce window. */
  fsEvent(): void {
    if (this.stopped) return;
    if (this.debounceTimer) this.clock.clearTimeout(this.debounceTimer);
    this.debounceTimer = this.clock.setTimeout(() => {
      this.debounceTimer = null;
      // While the hub is down, edits are simply picked up by the cycle that runs on recovery.
      if (!this.hubDown) this.trigger("fs");
    }, this.debounceMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of [this.retryTimer, this.debounceTimer]) if (t) this.clock.clearTimeout(t);
    for (const t of [this.interval, this.wakeTimer]) if (t) this.clock.clearInterval(t);
    await this.idle;
  }

  private wakeCheck(): void {
    const now = this.clock.now();
    const gap = now - this.lastWakeTick;
    this.lastWakeTick = now;
    if (gap > this.wakeCheckMs + this.wakeSlackMs) {
      void this.o.log.info("wake", { slept: `${Math.round(gap / 1000)}s` });
      void this.tick("wake");
    }
  }

  /** Interval and wake: a normal cycle, or while the hub is down a silent probe first. */
  private async tick(reason: string): Promise<void> {
    if (this.stopped) return;
    if (!this.hubDown) return this.trigger(reason);
    if (this.running) return;
    if (await this.o.probe()) {
      if (this.retryTimer) this.clock.clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.trigger(`${reason}-probe`);
    }
  }

  private trigger(_reason: string): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.idle = this.run();
  }

  private schedule(ms: number): void {
    if (this.retryTimer) this.clock.clearTimeout(this.retryTimer);
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null;
      this.trigger("retry");
    }, ms);
  }

  private async run(): Promise<void> {
    this.running = true;
    try {
      do {
        this.again = false;
        await this.once();
      } while (this.again && !this.stopped);
    } finally {
      this.running = false;
    }
  }

  private async once(): Promise<void> {
    const log = this.o.log;
    let r: CycleResult;
    try {
      r = await this.o.cycle();
    } catch (e) {
      const msg = (e as Error).message;
      if (e instanceof HubUnreachableError) {
        this.failures++;
        const step = this.steps[Math.min(this.failures - 1, this.steps.length - 1)]!;
        // One line per backoff step; at the last step it stays quiet until recovery.
        if (this.failures <= this.steps.length) {
          await log.warn("hub-unreachable", { attempt: this.failures, retryIn: `${step / 1000}s`, error: msg });
        }
        await this.o.report({ lastError: "hub unreachable", hubReachable: false });
        this.schedule(step);
        return;
      }
      if (e instanceof FirstSyncRequired) {
        // Needs a human; say so once and wait for the next tick.
        if (this.blockedMessage !== msg) await log.warn("blocked", { reason: msg });
        this.blockedMessage = msg;
        await this.o.report({ lastError: msg, hubReachable: true });
        return;
      }
      if (e instanceof CycleBusy) return; // `hsync once` is running; the next tick catches up
      // Anything else (hub HTTP error, I/O error): back off like an outage, but log every distinct error.
      this.failures++;
      const step = this.steps[Math.min(this.failures - 1, this.steps.length - 1)]!;
      if (this.lastErrorMessage !== msg || this.failures <= this.steps.length) {
        await log.warn("cycle-error", { attempt: this.failures, retryIn: `${step / 1000}s`, error: msg });
      }
      this.lastErrorMessage = msg;
      await this.o.report({ lastError: msg.slice(0, 500) });
      this.schedule(step);
      return;
    }
    if (this.failures > 0) await log.info("hub-reachable", { after: `${this.failures} failed attempt(s)` });
    this.failures = 0;
    this.blockedMessage = null;
    this.lastErrorMessage = null;
    await this.o.report({ hubReachable: true, lastCycleAt: new Date(this.clock.now()).toISOString() });
    if (r.skipped.some((x) => RETRYABLE_SKIP.test(x.why)) && this.followUps < this.maxFollowUps) {
      this.followUps++;
      this.schedule(this.followUpMs);
    } else {
      this.followUps = 0;
    }
  }
}

/** TCP connect to the hub's host:port within `timeoutMs`. */
export function tcpProbe(hubUrl: string, timeoutMs = 3000): () => Promise<boolean> {
  const u = new URL(hubUrl);
  const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return () =>
    new Promise((resolve) => {
      const sock = connect({ host, port });
      const done = (ok: boolean) => {
        sock.destroy();
        resolve(ok);
      };
      sock.setTimeout(timeoutMs, () => done(false));
      sock.once("connect", () => done(true));
      sock.once("error", () => done(false));
    });
}
