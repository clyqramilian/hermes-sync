// Hub-side state in the state dir: tombstones, per-client status, hub heartbeat, NEEDS_ATTENTION
// (SPEC §4.2, §6.1, §9). All files are small JSON, written atomically.
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "../fsutil.js";
import { Ledger } from "../conflicts.js";
import type { Settings } from "../config.js";

export const TOMBSTONE_TTL_MS = 30 * 24 * 3600 * 1000;
export const STALE_CLIENT_MS = 24 * 3600 * 1000;
export const HUB_HEARTBEAT_STALE_MS = 5 * 60 * 1000;

export type Tombstone = { sha256: string; deletedAt: string };

/**
 * Status a client reports via PUT /status and `hsync status --json` prints (SPEC §13.3: keep stable).
 * The first five fields are the stable contract; lastCycleAt and hubReachable were added in
 * milestone 6 and are optional (older clients do not send them).
 */
export type HostStatus = {
  host: string;
  conflicts: number;
  overLimit: number;
  lastSync: string | null;
  lastError: string | null;
  lastCycleAt?: string | null;
  hubReachable?: boolean;
};
export type StoredClient = HostStatus & { seenAt: string };
export type UnionStatus = {
  conflicts: number;
  overLimit: number;
  lastSync: string | null;
  lastError: string | null;
  hosts: Record<string, HostStatus & { role: "hub" | "client"; seenAt: string | null }>;
};

async function readJson<T>(p: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(p, "utf8")) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(p: string, v: unknown): Promise<void> {
  await atomicWrite(p, Buffer.from(JSON.stringify(v, null, 2) + "\n"), 0o600);
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** Validate a PUT /status body. Returns an error message or the normalized status. */
export function validateStatus(body: unknown): HostStatus | string {
  if (!body || typeof body !== "object") return "body must be a JSON object";
  const b = body as Record<string, unknown>;
  if (typeof b.host !== "string" || !HOST_RE.test(b.host)) return "host must match [A-Za-z0-9._-]{1,63}";
  for (const k of ["conflicts", "overLimit"] as const) {
    if (!Number.isSafeInteger(b[k]) || (b[k] as number) < 0) return `${k} must be a non-negative integer`;
  }
  if (b.lastSync !== null && (typeof b.lastSync !== "string" || Number.isNaN(Date.parse(b.lastSync)))) return "lastSync must be an ISO date or null";
  if (b.lastError !== null && (typeof b.lastError !== "string" || b.lastError.length > 500)) return "lastError must be a string (max 500) or null";
  if (b.lastCycleAt !== undefined && b.lastCycleAt !== null && (typeof b.lastCycleAt !== "string" || Number.isNaN(Date.parse(b.lastCycleAt)))) {
    return "lastCycleAt must be an ISO date or null";
  }
  if (b.hubReachable !== undefined && typeof b.hubReachable !== "boolean") return "hubReachable must be a boolean";
  const st: HostStatus = { host: b.host, conflicts: b.conflicts as number, overLimit: b.overLimit as number, lastSync: b.lastSync as string | null, lastError: b.lastError as string | null };
  if (b.lastCycleAt !== undefined) st.lastCycleAt = b.lastCycleAt as string | null;
  if (b.hubReachable !== undefined) st.hubReachable = b.hubReachable as boolean;
  return st;
}

export class HubState {
  readonly tombstonesPath: string;
  readonly clientsPath: string;
  readonly heartbeatPath: string;

  constructor(private readonly s: Settings, private readonly now: () => number = () => Date.now()) {
    this.tombstonesPath = path.join(s.stateDir, "tombstones.json");
    this.clientsPath = path.join(s.stateDir, "clients.json");
    this.heartbeatPath = path.join(s.stateDir, "hub.json");
  }

  async tombstones(): Promise<Record<string, Tombstone>> {
    const all = await readJson<Record<string, Tombstone>>(this.tombstonesPath, {});
    const cutoff = this.now() - TOMBSTONE_TTL_MS;
    return Object.fromEntries(Object.entries(all).filter(([, t]) => Date.parse(t.deletedAt) >= cutoff));
  }

  async addTombstone(rel: string, sha: string): Promise<void> {
    const t = await this.tombstones();
    t[rel] = { sha256: sha, deletedAt: new Date(this.now()).toISOString() };
    await writeJson(this.tombstonesPath, t);
  }

  async clearTombstone(rel: string): Promise<void> {
    const t = await this.tombstones();
    if (!(rel in t)) return;
    delete t[rel];
    await writeJson(this.tombstonesPath, t);
  }

  async pruneTombstones(): Promise<void> {
    await writeJson(this.tombstonesPath, await this.tombstones());
  }

  async recordClient(st: HostStatus): Promise<void> {
    const all = await readJson<Record<string, StoredClient>>(this.clientsPath, {});
    all[st.host] = { ...st, seenAt: new Date(this.now()).toISOString() };
    await writeJson(this.clientsPath, all);
  }

  async heartbeat(lastError: string | null = null): Promise<void> {
    await writeJson(this.heartbeatPath, { at: new Date(this.now()).toISOString(), lastError });
  }

  /** The hub's own open items, from its conflict ledger (acknowledged and first-sync items don't count). */
  async hubOwnStatus(): Promise<HostStatus & { seenAt: string | null }> {
    const hb = await readJson<{ at?: string; lastError?: string | null } | null>(this.heartbeatPath, null);
    const running = hb?.at && this.now() - Date.parse(hb.at) <= HUB_HEARTBEAT_STALE_MS;
    const c = (await Ledger.load(this.s.stateDir, this.s.conflictsDir)).counts();
    return {
      host: this.s.host,
      conflicts: c.conflicts,
      overLimit: c.overLimit,
      lastSync: null,
      lastError: running ? (hb?.lastError ?? null) : "hub not running",
      seenAt: hb?.at ?? null,
    };
  }

  /** Union over the hub and every client; clients unseen for 24 h report lastError "stale". */
  async union(): Promise<UnionStatus> {
    const hosts: UnionStatus["hosts"] = {};
    const hub = await this.hubOwnStatus();
    hosts[hub.host] = { ...hub, role: "hub" };
    const clients = await readJson<Record<string, StoredClient>>(this.clientsPath, {});
    for (const c of Object.values(clients)) {
      const stale = this.now() - Date.parse(c.seenAt) > STALE_CLIENT_MS;
      hosts[c.host] = {
        host: c.host, conflicts: c.conflicts, overLimit: c.overLimit, lastSync: c.lastSync,
        lastError: stale ? "stale" : c.lastError, role: "client", seenAt: c.seenAt,
        ...(c.lastCycleAt !== undefined ? { lastCycleAt: c.lastCycleAt } : {}),
        ...(c.hubReachable !== undefined ? { hubReachable: c.hubReachable } : {}),
      };
    }
    const list = Object.values(hosts);
    const syncs = list.map((h) => h.lastSync).filter((x): x is string => x !== null).sort();
    const errors = list.filter((h) => h.lastError !== null).map((h) => `${h.host}: ${h.lastError}`);
    return {
      conflicts: list.reduce((a, h) => a + h.conflicts, 0),
      overLimit: list.reduce((a, h) => a + h.overLimit, 0),
      lastSync: syncs.length ? syncs[syncs.length - 1]! : null,
      lastError: errors.length ? errors.join("; ") : null,
      hosts,
    };
  }

  /** NEEDS_ATTENTION exists exactly while some host has conflicts or over-limit items. */
  async refreshNeedsAttention(): Promise<boolean> {
    const u = await this.union();
    const needs = u.conflicts > 0 || u.overLimit > 0;
    if (needs) {
      const lines = Object.values(u.hosts)
        .filter((h) => h.conflicts || h.overLimit)
        .map((h) => `${h.host}: conflicts=${h.conflicts} overLimit=${h.overLimit}`);
      await writeFile(this.s.needsAttentionPath, lines.join("\n") + "\n", { mode: 0o600 });
    } else {
      await rm(this.s.needsAttentionPath, { force: true });
    }
    return needs;
  }
}
