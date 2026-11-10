// Tailnet identity of a caller (SPEC §4.3). The hub accepts a request only if `tailscale whois`
// names the configured login (and, if set, an allowed node). Every failure is a refusal.
import { execFile } from "node:child_process";

export type WhoisIdentity = { loginName: string; nodeName: string; hostName: string };

/** The seam unit tests fake. `lookup` throws or returns null when identity cannot be established. */
export interface Whois {
  lookup(ip: string): Promise<WhoisIdentity | null>;
}

/** Parse `tailscale whois --json` output; null on anything unexpected. */
export function parseWhoisJson(stdout: string): WhoisIdentity | null {
  let j: unknown;
  try {
    j = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object") return null;
  const o = j as { Node?: { Name?: unknown; ComputedName?: unknown; Hostinfo?: { Hostname?: unknown } }; UserProfile?: { LoginName?: unknown } };
  const login = o.UserProfile?.LoginName;
  const name = o.Node?.Name;
  if (typeof login !== "string" || !login || typeof name !== "string" || !name) return null;
  const host = o.Node?.ComputedName ?? o.Node?.Hostinfo?.Hostname;
  return { loginName: login, nodeName: name.replace(/\.$/, ""), hostName: typeof host === "string" ? host : "" };
}

export class TailscaleCliWhois implements Whois {
  constructor(private readonly bin = "tailscale", private readonly timeoutMs = 3000) {}

  lookup(ip: string): Promise<WhoisIdentity | null> {
    return new Promise((resolve) => {
      execFile(this.bin, ["whois", "--json", ip], { timeout: this.timeoutMs, maxBuffer: 1 << 20 }, (err, stdout) => {
        resolve(err ? null : parseWhoisJson(stdout));
      });
    });
  }
}

/** Caches positive answers briefly so every request does not exec the CLI. Negatives are never cached. */
export class CachedWhois implements Whois {
  private cache = new Map<string, { id: WhoisIdentity; until: number }>();
  constructor(private readonly inner: Whois, private readonly ttlMs = 30_000, private readonly now = () => Date.now()) {}

  async lookup(ip: string): Promise<WhoisIdentity | null> {
    const hit = this.cache.get(ip);
    if (hit && hit.until > this.now()) return hit.id;
    let id: WhoisIdentity | null;
    try {
      id = await this.inner.lookup(ip);
    } catch {
      id = null;
    }
    if (id) this.cache.set(ip, { id, until: this.now() + this.ttlMs });
    else this.cache.delete(ip);
    return id;
  }
}

export type IdentityPolicy = { allowedTailnetLogin: string; allowedNodes?: string[] };

/** Login must match exactly (case-insensitive); nodes match the FQDN or its first label. */
export function identityAllowed(id: WhoisIdentity | null, p: IdentityPolicy): boolean {
  if (!id || !p.allowedTailnetLogin) return false;
  if (id.loginName.toLowerCase() !== p.allowedTailnetLogin.toLowerCase()) return false;
  if (p.allowedNodes && p.allowedNodes.length > 0) {
    const names = new Set([id.nodeName, id.nodeName.split(".")[0] ?? "", id.hostName].map((s) => s.toLowerCase()).filter(Boolean));
    return p.allowedNodes.some((n) => names.has(n.toLowerCase().replace(/\.$/, "")));
  }
  return true;
}
