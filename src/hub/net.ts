// Where the hub may listen and whom it may hear from (SPEC §4.2): the Tailscale address only.
import net from "node:net";
import os from "node:os";

/** 100.64.0.0/10 (Tailscale IPv4) or fd7a:115c:a1e0::/48 (Tailscale IPv6), incl. IPv4-mapped IPv6. */
export function isTailnetAddress(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (net.isIPv4(v4)) {
    const [a, b] = v4.split(".").map(Number) as [number, number];
    return a === 100 && b >= 64 && b <= 127;
  }
  if (net.isIPv6(ip)) return /^fd7a:115c:a1e0:/i.test(expandV6(ip));
  return false;
}

function expandV6(ip: string): string {
  const [head, tail] = ip.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - h.length - t.length).fill("0");
  return [...h, ...fill, ...t].map((x) => x.padStart(4, "0")).join(":");
}

export type Interfaces = ReturnType<typeof os.networkInterfaces>;

export class BindError extends Error {}

/**
 * The address to listen on: the configured one (must be a Tailscale address or loopback, never a
 * wildcard), else the single Tailscale IPv4 found on the machine's interfaces.
 */
export function resolveBindAddress(configured: string | undefined, ifaces: Interfaces = os.networkInterfaces()): string {
  if (configured !== undefined) {
    if (configured === "0.0.0.0" || configured === "::" || configured === "" || configured === "*") {
      throw new BindError(`refusing to bind to wildcard address "${configured}"; the hub listens on its Tailscale address only`);
    }
    if (!net.isIP(configured)) throw new BindError(`bind address "${configured}" is not an IP address`);
    if (!isTailnetAddress(configured) && configured !== "127.0.0.1" && configured !== "::1") {
      throw new BindError(`bind address ${configured} is not a Tailscale address (100.64.0.0/10)`);
    }
    return configured;
  }
  const found = new Set<string>();
  for (const list of Object.values(ifaces)) {
    for (const a of list ?? []) if (a.family === "IPv4" && isTailnetAddress(a.address)) found.add(a.address);
  }
  if (found.size === 0) throw new BindError("no Tailscale IPv4 address found on this machine; is tailscaled up?");
  if (found.size > 1) throw new BindError(`several Tailscale addresses found (${[...found].join(", ")}); set "bind" in config.json`);
  return [...found][0]!;
}
