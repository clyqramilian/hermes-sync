// Client side of the hub API (SPEC §4.2).
import type { FileEntry } from "../scan.js";
import type { HostStatus } from "../hub/state.js";

export type Manifest = {
  protocol: number;
  host: string;
  files: Record<string, FileEntry>;
  tombstones: Record<string, { sha256: string; deletedAt: string }>;
  bundledPristine: string[];
  bundledPristineLoose: string[];
  limits: { memory: number; user: number };
  excludedCount?: number;
};

export class HubUnreachableError extends Error {}
export class HubError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type PutResult = { ok: true; sha256: string } | { ok: false; status: number; current?: string; retryable: boolean };

export class HubClient {
  constructor(private readonly baseUrl: string, private readonly token: string, private readonly timeoutMs = 20_000) {}

  private async req(method: string, p: string, init: { body?: Uint8Array | string; headers?: Record<string, string> } = {}): Promise<Response> {
    try {
      return await fetch(this.baseUrl + p, {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...init.headers },
        // Uint8Array is a valid fetch body at runtime; @types/node 20's BodyInit just doesn't list it.
        body: init.body as RequestInit["body"],
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new HubUnreachableError(`hub unreachable: ${(e as Error).cause ? String((e as { cause: { code?: string } }).cause.code ?? (e as Error).message) : (e as Error).message}`);
    }
  }

  private async fail(r: Response): Promise<never> {
    let msg = r.statusText;
    try {
      msg = ((await r.json()) as { error?: string }).error ?? msg;
    } catch {
      // not JSON
    }
    throw new HubError(r.status, `hub ${r.status}: ${msg}`);
  }

  async manifest(): Promise<Manifest> {
    const r = await this.req("GET", "/manifest");
    if (!r.ok) return this.fail(r);
    const m = (await r.json()) as Manifest;
    if (m.protocol !== 1) throw new HubError(0, `hub speaks protocol ${String(m.protocol)}, this client speaks 1`);
    return m;
  }

  async getFile(path: string): Promise<{ data: Buffer; sha256: string; exec: boolean } | null> {
    const r = await this.req("GET", `/file?path=${encodeURIComponent(path)}`);
    if (r.status === 404) return null;
    if (!r.ok) return this.fail(r);
    return { data: Buffer.from(await r.arrayBuffer()), sha256: r.headers.get("x-hsync-sha256") ?? "", exec: r.headers.get("x-hsync-exec") === "1" };
  }

  async putFile(path: string, data: Uint8Array, ifMatch: string, exec?: boolean): Promise<PutResult> {
    const headers: Record<string, string> = { "if-match": ifMatch, "content-type": "application/octet-stream" };
    if (exec !== undefined) headers["x-hsync-exec"] = exec ? "1" : "0";
    const r = await this.req("PUT", `/file?path=${encodeURIComponent(path)}`, { body: data, headers });
    if (r.ok) return { ok: true, sha256: ((await r.json()) as { sha256: string }).sha256 };
    return this.writeFailure(r);
  }

  async deleteFile(path: string, ifMatch: string): Promise<PutResult> {
    const r = await this.req("DELETE", `/file?path=${encodeURIComponent(path)}`, { headers: { "if-match": ifMatch } });
    if (r.ok) return { ok: true, sha256: "absent" };
    return this.writeFailure(r);
  }

  private async writeFailure(r: Response): Promise<PutResult> {
    let body: { current?: string; error?: string } = {};
    try {
      body = (await r.json()) as typeof body;
    } catch {
      // ignore
    }
    // 409 and 503 mean "the world moved or is busy": re-diff next cycle. Anything else is an error.
    if (r.status === 409 || r.status === 503) return { ok: false, status: r.status, current: body.current, retryable: true };
    throw new HubError(r.status, `hub ${r.status}: ${body.error ?? r.statusText}`);
  }

  async putStatus(st: HostStatus): Promise<void> {
    const r = await this.req("PUT", "/status", { body: JSON.stringify(st), headers: { "content-type": "application/json" } });
    if (!r.ok) return this.fail(r);
  }
}
