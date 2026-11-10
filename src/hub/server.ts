// Hub HTTP API (SPEC §4.2, §4.3). Every request passes three gates in order:
//   1. source address is a Tailscale address        -> else 403
//   2. bearer token matches ~/.hermes-sync/token    -> else 401
//   3. tailscale whois names the allowed login/node -> else 403 (any whois error is a refusal)
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, stat, unlink } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import type { Settings } from "../config.js";
import { ABSENT, atomicWrite, pruneEmptyDirs, sha256, snapshotToHistory, withExec } from "../fsutil.js";
import { readMemoryLimits } from "../hermesConfig.js";
import type { Logger } from "../log.js";
import { charCount, isCanonical, maxEntryChars, parseMemoryFile } from "../memory/format.js";
import { openMemoryLock, type LockOptions } from "../memory/lock.js";
import { checkOnDisk, classifyPath, MAX_FILE_BYTES } from "../paths.js";
import { HomeScanner } from "../scan.js";
import { isTailnetAddress } from "./net.js";
import { HubState, validateStatus } from "./state.js";
import { identityAllowed, type Whois } from "./whois.js";

export const PROTOCOL_VERSION = 1;
const STATUS_BODY_MAX = 16 * 1024;

export type HubOptions = {
  settings: Settings;
  token: string;
  whois: Whois;
  logger: Logger;
  /** Gate 1. Default: Tailscale addresses only. Unit tests on loopback replace it. */
  allowRemote?: (ip: string) => boolean;
  /** SPEC §6.4: a skill file modified less than this long ago is busy (default 2000 ms). */
  busyWindowMs?: number;
  lock?: Omit<LockOptions, "python">;
  now?: () => number;
};

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}, readonly headers: Record<string, string> = {}) {
    super(message);
  }
}

/** One write at a time: keeps compare-then-replace atomic with respect to other hub requests. */
class Mutex {
  private tail = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const r = this.tail.then(fn);
    this.tail = r.then(() => undefined, () => undefined);
    return r;
  }
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (\S+)$/.exec(header ?? "");
  if (!m || !token) return false;
  const a = createHash("sha256").update(m[1]!).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "content-type": "application/json", "content-length": String(data.length), "cache-control": "no-store", ...headers });
  res.end(data);
}

async function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? NaN);
  if (Number.isFinite(declared) && declared > max) throw new HttpError(413, "body too large");
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) throw new HttpError(413, "body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function ifMatch(req: http.IncomingMessage): string {
  const v = req.headers["if-match"];
  if (typeof v !== "string" || !v) throw new HttpError(428, "If-Match header required (sha256 hex or \"absent\")");
  const s = v.replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
  if (s !== ABSENT && !/^[0-9a-f]{64}$/.test(s)) throw new HttpError(400, "If-Match must be a sha256 hex or \"absent\"");
  return s;
}

export function createHubServer(o: HubOptions): http.Server {
  const s = o.settings;
  const now = o.now ?? (() => Date.now());
  const allowRemote = o.allowRemote ?? isTailnetAddress;
  const busyMs = o.busyWindowMs ?? 2000;
  const lockOpts: LockOptions = { ...o.lock, python: s.python };
  const scanner = new HomeScanner(s.hermesHome, s.bundledSkillsDir);
  const state = new HubState(s, now);
  const writes = new Mutex();
  const log = o.logger;

  const target = (rel: string) => path.join(s.hermesHome, ...rel.split("/"));

  function pathParam(url: URL) {
    const p = url.searchParams.get("path");
    const c = classifyPath(p);
    if (c.kind === "rejected") throw new HttpError(400, `path rejected: ${c.reason}`);
    return c;
  }

  async function manifest(): Promise<unknown> {
    const scan = await scanner.scan();
    const tomb = await state.tombstones();
    for (const p of Object.keys(scan.files)) delete tomb[p];
    return {
      protocol: PROTOCOL_VERSION,
      host: s.host,
      files: scan.files,
      tombstones: tomb,
      bundledPristine: scan.bundledPristine,
      bundledPristineLoose: scan.bundledPristineLoose,
      limits: await readMemoryLimits(s.hermesHome),
      skipped: scan.skipped,
      excludedCount: scan.excludedCount,
    };
  }

  async function getFile(url: URL, res: http.ServerResponse): Promise<void> {
    const c = pathParam(url);
    const disk = await checkOnDisk(s.hermesHome, c.rel);
    if (!disk.ok) throw new HttpError(403, `refused: ${disk.reason}`);
    if (!disk.exists) throw new HttpError(404, "absent");
    let data: Buffer;
    if (c.kind === "memory") {
      // SPEC §5.4: memory is read under Hermes's lock.
      const l = await openMemoryLock(disk.abs, lockOpts);
      if (!l.ok) throw new HttpError(503, `memory busy: ${l.reason}`, {}, { "retry-after": "5" });
      data = l.session.content;
      await l.session.abort();
      if (!l.session.exists) throw new HttpError(404, "absent");
    } else {
      data = await readFile(disk.abs);
    }
    if (data.length > MAX_FILE_BYTES) throw new HttpError(403, "refused: file over 1 MB");
    const sha = sha256(data);
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(data.length),
      etag: `"${sha}"`,
      "x-hsync-sha256": sha,
      "x-hsync-exec": disk.stat.mode & 0o100 ? "1" : "0",
      "cache-control": "no-store",
    });
    res.end(data);
  }

  function checkMemoryBody(rel: string, body: Buffer, limits: { memory: number; user: number }): void {
    if (!isCanonical(body)) throw new HttpError(422, "memory body is not in Hermes's canonical format");
    const entries = parseMemoryFile(body);
    const limit = rel === "memories/USER.md" ? limits.user : limits.memory;
    const chars = charCount(entries);
    if (chars > limit) throw new HttpError(422, "memory body over the hub's char limit", { chars, limit });
    if (maxEntryChars(entries) > limit) throw new HttpError(422, "memory entry longer than the whole limit", { limit });
  }

  async function putFile(url: URL, req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const c = pathParam(url);
    const expect = ifMatch(req);
    const execHeader = req.headers["x-hsync-exec"];
    const exec = execHeader === "1" ? true : execHeader === "0" ? false : undefined;
    const body = await readBody(req, MAX_FILE_BYTES);
    const newSha = sha256(body);

    return writes.run(async () => {
      const disk = await checkOnDisk(s.hermesHome, c.rel);
      if (!disk.ok) throw new HttpError(403, `refused: ${disk.reason}`);

      if (c.kind === "memory") {
        checkMemoryBody(c.rel, body, await readMemoryLimits(s.hermesHome));
        const l = await openMemoryLock(target(c.rel), lockOpts);
        if (!l.ok) throw new HttpError(503, `memory busy: ${l.reason}`, {}, { "retry-after": "5" });
        const { session } = l;
        if (session.sha256 !== expect) {
          await session.abort();
          throw new HttpError(409, "If-Match does not match current content", { current: session.sha256 });
        }
        if (session.sha256 === newSha) {
          await session.abort();
          return { sha256: newSha, changed: false };
        }
        let snap: string | undefined;
        if (session.exists) snap = await snapshotToHistory(s.historyDir, c.rel, session.content);
        const r = await session.commit(body);
        if (!r.ok) throw new HttpError(503, `memory busy: ${r.reason}`, {}, { "retry-after": "5" });
        await log.info("put", { path: c.rel, from: session.sha256, to: newSha, history: snap ? path.basename(snap) : undefined });
        return { sha256: newSha, changed: true };
      }

      // skill file
      const current = disk.exists ? sha256(await readFile(disk.abs)) : ABSENT;
      if (current !== expect) throw new HttpError(409, "If-Match does not match current content", { current });
      if (disk.exists && busyMs > 0 && now() - disk.stat.mtimeMs < busyMs) throw new HttpError(503, "file is being written", {}, { "retry-after": "2" });
      const mode = disk.exists ? withExec(disk.stat.mode, exec ?? (disk.stat.mode & 0o100) !== 0) : exec ? 0o755 : 0o644;
      if (current === newSha && disk.exists && (disk.stat.mode & 0o777) === mode) return { sha256: newSha, changed: false };
      let snap: string | undefined;
      if (disk.exists) snap = await snapshotToHistory(s.historyDir, c.rel, disk.abs);
      // Re-check right before the replace: a writer outside hsync may have changed it meanwhile.
      if (disk.exists) {
        const again = sha256(await readFile(disk.abs));
        if (again !== current) throw new HttpError(409, "file changed during write", { current: again });
      }
      await atomicWrite(target(c.rel), body, mode);
      await state.clearTombstone(c.rel);
      await log.info("put", { path: c.rel, from: current, to: newSha, mode: mode.toString(8), history: snap ? path.basename(snap) : undefined });
      return { sha256: newSha, changed: true };
    });
  }

  async function deleteFile(url: URL, req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const c = pathParam(url);
    if (c.kind === "memory") throw new HttpError(400, "memory files are merged by entry and never deleted");
    const expect = ifMatch(req);
    return writes.run(async () => {
      const disk = await checkOnDisk(s.hermesHome, c.rel);
      if (!disk.ok) throw new HttpError(403, `refused: ${disk.reason}`);
      if (!disk.exists) {
        const t = (await state.tombstones())[c.rel];
        if (t && t.sha256 === expect) return { deleted: false, alreadyDeleted: true };
        throw new HttpError(404, "absent");
      }
      const current = sha256(await readFile(disk.abs));
      if (current !== expect) throw new HttpError(409, "If-Match does not match current content", { current });
      if (busyMs > 0 && now() - disk.stat.mtimeMs < busyMs) throw new HttpError(503, "file is being written", {}, { "retry-after": "2" });
      const snap = await snapshotToHistory(s.historyDir, c.rel, disk.abs); // SPEC §12.3: snapshot before every delete
      await unlink(disk.abs);
      await pruneEmptyDirs(path.dirname(disk.abs), path.join(s.hermesHome, "skills"));
      await state.addTombstone(c.rel, current);
      await log.info("delete", { path: c.rel, sha: current, history: path.basename(snap) });
      return { deleted: true };
    });
  }

  async function putStatus(req: http.IncomingMessage): Promise<void> {
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req, STATUS_BODY_MAX)).toString("utf8"));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, "status body is not JSON");
    }
    const st = validateStatus(body);
    if (typeof st === "string") throw new HttpError(400, st);
    await state.recordClient(st);
    await state.refreshNeedsAttention();
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const ip = req.socket.remoteAddress ?? "";
    if (!allowRemote(ip)) {
      await log.warn("refused", { ip, why: "not a tailnet address" });
      throw new HttpError(403, "not a tailnet address");
    }
    if (!tokenMatches(req.headers.authorization, o.token)) {
      await log.warn("refused", { ip, why: "bad or missing token" });
      throw new HttpError(401, "missing or wrong bearer token", {}, { "www-authenticate": "Bearer" });
    }
    let id = null;
    try {
      id = await o.whois.lookup(ip);
    } catch {
      id = null;
    }
    if (!identityAllowed(id, { allowedTailnetLogin: s.allowedTailnetLogin ?? "", allowedNodes: s.allowedNodes })) {
      await log.warn("refused", { ip, why: id ? "tailnet identity not allowed" : "whois failed", login: id?.loginName, node: id?.nodeName });
      throw new HttpError(403, id ? "tailnet identity not allowed" : "whois failed (fail closed)");
    }

    const url = new URL(req.url ?? "/", "http://hub");
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case "GET /manifest":
        return sendJson(res, 200, await manifest());
      case "GET /file":
        return getFile(url, res);
      case "PUT /file":
        return sendJson(res, 200, await putFile(url, req));
      case "DELETE /file":
        return sendJson(res, 200, await deleteFile(url, req));
      case "PUT /status":
        await putStatus(req);
        res.writeHead(204).end();
        return;
      default:
        if (["/manifest", "/file", "/status"].includes(url.pathname)) throw new HttpError(405, "method not allowed");
        throw new HttpError(404, "not found");
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(async (e: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (e instanceof HttpError) {
        // Drain whatever body is left so the client sees the status instead of a reset.
        req.resume();
        return sendJson(res, e.status, { error: e.message, ...e.extra }, e.headers);
      }
      await log.warn("error", { route: `${req.method} ${req.url?.split("?")[0]}`, code: (e as NodeJS.ErrnoException).code ?? "internal" });
      sendJson(res, 500, { error: "internal error" });
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return server;
}

/** Delete history snapshots older than 30 days (SPEC §7.3). */
export async function cleanHistory(historyDir: string, now = Date.now()): Promise<number> {
  const { readdir, rm } = await import("node:fs/promises");
  const cutoff = now - 30 * 24 * 3600 * 1000;
  let removed = 0;
  async function walk(dir: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = path.join(dir, n);
      const st = await stat(p).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) await walk(p);
      else if (st.mtimeMs < cutoff) {
        await rm(p, { force: true });
        removed++;
      }
    }
  }
  await walk(historyDir);
  return removed;
}
