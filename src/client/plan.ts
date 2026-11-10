// Skills three-way planner (SPEC §6). Pure: takes local L, remote R and base B per path and
// returns actions. A version is content sha256 plus the exec bit (the only mode bit synced).
//
// Normal cycle, per in-scope path:
//   L == R                         nothing (base adopts L)
//   L == B, R != B                 take remote  (R absent: delete locally)
//   R == B, L != B                 push local   (L absent: DELETE on hub)
//   L, R, B all differ:
//     L absent (deleted here, modified there)   pull: keep the modified file
//     R absent (deleted there, modified here)   push: keep the modified file
//     both present                              conflict: newer mtime wins, loser to conflicts/
// First sync (no base): only on hub -> copy down; identical -> adopt; differ -> hub wins (local
// copy to conflicts/); only local inside a skill dir the hub has -> hub wins (local file parked in
// conflicts/ and removed); only local elsewhere -> copy up. No mtime tiebreak.

export type Ver = { sha256: string; exec: boolean; mtime: number };
export type BaseVer = { sha256: string; exec: boolean };

export type Action =
  | { kind: "pull"; path: string; remote: Ver; local: Ver | null; why: PullWhy; parkLocal: boolean }
  | { kind: "push"; path: string; local: Ver; remote: Ver | null; why: PushWhy; parkRemote: boolean }
  | { kind: "delete-local"; path: string; local: Ver; why: "deleted-on-hub" }
  | { kind: "delete-remote"; path: string; remote: Ver; why: "deleted-locally" }
  | { kind: "park-local"; path: string; local: Ver; why: "first-sync-hub-wins" }
  | { kind: "adopt"; path: string; ver: BaseVer; why: "identical" }
  | { kind: "forget"; path: string }
  | { kind: "defer"; path: string; why: "busy" }
  | { kind: "excluded"; path: string; why: "bundled" };

export type PullWhy = "changed-on-hub" | "kept-modified" | "conflict-hub-newer" | "first-sync-copy-down" | "first-sync-hub-wins";
export type PushWhy = "changed-locally" | "kept-modified" | "conflict-local-newer" | "first-sync-copy-up";

export type PlanInput = {
  local: ReadonlyMap<string, Ver>;
  remote: ReadonlyMap<string, Ver>;
  /** null on first sync. */
  base: ReadonlyMap<string, BaseVer> | null;
  inScope(path: string): boolean;
  /** Owning skill dir across both sides (null for loose files). */
  owner(path: string): string | null;
  remoteDirs: ReadonlySet<string>;
  now: number;
  busyWindowMs?: number;
};

const key = (v: BaseVer | null | undefined) => (v ? `${v.sha256}:${v.exec ? 1 : 0}` : null);

export function planSkills(inp: PlanInput): Action[] {
  const busyMs = inp.busyWindowMs ?? 2000;
  const first = inp.base === null;
  const base = inp.base ?? new Map<string, BaseVer>();
  const paths = [...new Set([...inp.local.keys(), ...inp.remote.keys(), ...base.keys()])].sort();
  const out: Action[] = [];

  for (const path of paths) {
    const l = inp.local.get(path) ?? null;
    const r = inp.remote.get(path) ?? null;
    const b = base.get(path) ?? null;

    if (!inp.inScope(path)) {
      if (l || r) out.push({ kind: "excluded", path, why: "bundled" });
      else if (b) out.push({ kind: "forget", path });
      continue;
    }
    const kl = key(l);
    const kr = key(r);
    const kb = key(b);

    if (kl === kr) {
      if (l) {
        if (kb !== kl) out.push({ kind: "adopt", path, ver: { sha256: l.sha256, exec: l.exec }, why: "identical" });
      } else if (b) out.push({ kind: "forget", path });
      continue;
    }
    // Anything below touches the local file or ships its bytes: never while it is being written.
    if (l && busyMs > 0 && inp.now - l.mtime < busyMs) {
      out.push({ kind: "defer", path, why: "busy" });
      continue;
    }

    if (first) {
      if (r && !l) out.push({ kind: "pull", path, remote: r, local: null, why: "first-sync-copy-down", parkLocal: false });
      else if (r && l) out.push({ kind: "pull", path, remote: r, local: l, why: "first-sync-hub-wins", parkLocal: true });
      else if (l) {
        const o = inp.owner(path);
        if (o !== null && inp.remoteDirs.has(o)) out.push({ kind: "park-local", path, local: l, why: "first-sync-hub-wins" });
        else out.push({ kind: "push", path, local: l, remote: null, why: "first-sync-copy-up", parkRemote: false });
      }
      continue;
    }

    if (kl === kb) {
      if (r) out.push({ kind: "pull", path, remote: r, local: l, why: "changed-on-hub", parkLocal: false });
      else out.push({ kind: "delete-local", path, local: l!, why: "deleted-on-hub" });
      continue;
    }
    if (kr === kb) {
      if (l) out.push({ kind: "push", path, local: l, remote: r, why: "changed-locally", parkRemote: false });
      else out.push({ kind: "delete-remote", path, remote: r!, why: "deleted-locally" });
      continue;
    }
    // L, R and B all differ.
    if (!l) out.push({ kind: "pull", path, remote: r!, local: null, why: "kept-modified", parkLocal: false });
    else if (!r) out.push({ kind: "push", path, local: l, remote: null, why: "kept-modified", parkRemote: false });
    else if (l.mtime > r.mtime) out.push({ kind: "push", path, local: l, remote: r, why: "conflict-local-newer", parkRemote: true });
    else out.push({ kind: "pull", path, remote: r, local: l, why: "conflict-hub-newer", parkLocal: true });
  }
  return out;
}

/** Dry-run / first-sync categories (SPEC §6.5). */
export function category(a: Action): string {
  switch (a.kind) {
    case "pull":
      return a.why === "first-sync-copy-down" ? "copy-down" : a.why === "first-sync-hub-wins" ? "hub-wins" : a.parkLocal ? "conflict" : "pull";
    case "push":
      return a.why === "first-sync-copy-up" ? "copy-up" : a.parkRemote ? "conflict" : "push";
    case "park-local":
      return "hub-wins";
    case "adopt":
      return "identical";
    case "excluded":
      return "excluded-bundled";
    default:
      return a.kind;
  }
}
