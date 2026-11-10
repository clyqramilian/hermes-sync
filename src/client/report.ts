// `hsync once --dry-run` output (SPEC §10.5): what a cycle would pull, push, delete and conflict on,
// grouped, with counts. The same plan is available as JSON (`--json`). Paths and hashes only.
import type { Action, Ver } from "./plan.js";
import { category } from "./plan.js";
import type { MemoryPlan } from "./memory.js";

export type PlanReport = {
  firstSync: boolean;
  gated: boolean;
  hub: { host: string; url: string };
  hermesHome: string;
  skills: Array<{ category: string; path: string; why?: string; local: string | null; remote: string | null; winner?: "hub" | "local" }>;
  memory: Array<{
    file: string; kind: string; why?: string; chars?: number; limit?: number; added?: number; removed?: number;
    localOnly?: number; nearDuplicates?: number; push?: boolean; writeLocal?: boolean;
  }>;
  counts: Record<string, number>;
  excluded: { bundled: number; dotLocal: number; dotHub: number | null };
};

const short = (v: Ver | null) => (v ? `${v.sha256.slice(0, 12)}${v.exec ? "+x" : ""}` : null);

export function buildReport(
  actions: Action[], mem: MemoryPlan[],
  meta: { firstSync: boolean; gated: boolean; hubHost: string; hubUrl: string; hermesHome: string; dotLocal: number; dotHub: number | null },
): PlanReport {
  const counts: Record<string, number> = {};
  const skills: PlanReport["skills"] = [];
  for (const a of actions) {
    const c = category(a);
    counts[c] = (counts[c] ?? 0) + 1;
    if (a.kind === "excluded" || a.kind === "forget") continue;
    const local = "local" in a ? short(a.local) : a.kind === "adopt" ? short({ ...a.ver, mtime: 0 }) : null;
    const remote = "remote" in a ? short(a.remote) : a.kind === "adopt" ? local : null;
    const winner = a.kind === "pull" && a.parkLocal ? "hub" : a.kind === "push" && a.parkRemote ? "local" : undefined;
    skills.push({ category: c, path: a.path, why: "why" in a ? a.why : undefined, local, remote, ...(winner ? { winner } : {}) });
  }
  const memory: PlanReport["memory"] = mem
    .filter((p) => p.kind !== "none")
    .map((p) =>
      p.kind === "skip"
        ? { file: p.file, kind: "skip", why: p.why }
        : {
            file: p.file, kind: p.kind, chars: p.chars, limit: p.limit, added: p.stats.added, removed: p.stats.removed,
            localOnly: p.localOnly.length, nearDuplicates: p.stats.nearDuplicates.length,
            push: p.kind !== "over-limit" && p.pushRemote, writeLocal: p.kind !== "over-limit" && p.writeLocal,
          },
    );
  return {
    firstSync: meta.firstSync, gated: meta.gated, hub: { host: meta.hubHost, url: meta.hubUrl }, hermesHome: meta.hermesHome,
    skills, memory, counts,
    excluded: { bundled: counts["excluded-bundled"] ?? 0, dotLocal: meta.dotLocal, dotHub: meta.dotHub },
  };
}

const ORDER_FIRST = ["copy-down", "copy-up", "hub-wins", "identical", "defer"];
const ORDER_NORMAL = ["pull", "push", "delete-local", "delete-remote", "conflict", "identical", "defer"];
const HEADINGS: Record<string, string> = {
  "copy-down": "copy down (hub -> this machine)",
  "copy-up": "copy up (this machine -> hub)",
  "hub-wins": "hub wins (this machine's version goes to conflicts/, as info)",
  identical: "identical (recorded in the base, nothing copied)",
  defer: "deferred (being written right now; next cycle)",
  pull: "pull (hub -> this machine)",
  push: "push (this machine -> hub)",
  "delete-local": "delete here (deleted on the hub; history snapshot first)",
  "delete-remote": "delete on hub (deleted here; hub keeps a history snapshot)",
  conflict: "conflict (both changed; newer wins, the other goes to conflicts/)",
};

export function formatReport(r: PlanReport, opts: { listIdentical?: boolean } = {}): string[] {
  const out: string[] = [];
  out.push(`${r.firstSync ? "FIRST SYNC" : "sync"} plan: hub ${r.hub.host} (${r.hub.url}), hermes home ${r.hermesHome}`);
  const order = r.firstSync ? ORDER_FIRST : ORDER_NORMAL;
  let any = false;
  for (const cat of order) {
    const items = r.skills.filter((x) => x.category === cat);
    if (items.length === 0) continue;
    any = true;
    out.push(`  ${HEADINGS[cat] ?? cat}: ${items.length}`);
    if (cat === "identical" && !opts.listIdentical) continue;
    for (const x of items) {
      const detail =
        cat === "conflict" ? `  ${x.winner} is newer: keeps ${x.winner === "hub" ? x.remote : x.local}, parks ${x.winner === "hub" ? x.local : x.remote}`
        : cat === "pull" || cat === "copy-down" || cat === "hub-wins" ? `  ${x.local ?? "absent"} -> ${x.remote}`
        : cat === "push" || cat === "copy-up" ? `  ${x.remote ?? "absent"} -> ${x.local}`
        : "";
      out.push(`    ${x.path}${detail}`);
    }
  }
  if (!any) out.push("  skills: no changes");
  let memLines = 0;
  for (const m of r.memory) {
    if (m.kind === "skip") {
      out.push(`  memory ${m.file}: skipped (${m.why})`);
      memLines++;
      continue;
    }
    if (m.kind === "adopt" && !m.push && !m.writeLocal) continue;
    const bits = [`${m.chars}/${m.limit} chars`];
    if (m.added || m.removed) bits.push(`+${m.added} -${m.removed} entries`);
    if (m.localOnly) bits.push(`${m.localOnly} local-only entries go to conflicts/ (info)`);
    if (m.nearDuplicates) bits.push(`${m.nearDuplicates} near-duplicate pair(s)`);
    const writes = [m.push ? "push to hub" : "", m.writeLocal ? "write here" : ""].filter(Boolean).join(" + ");
    const what =
      m.kind === "over-limit" ? "OVER LIMIT: nothing written, merged text goes to conflicts/ and alerts"
      : m.kind === "hub-wins" ? `hub wins (${writes || "base only"})`
      : `${m.kind} (${writes || "base only"})`;
    out.push(`  memory ${m.file}: ${what}; ${bits.join(", ")}`);
    memLines++;
  }
  if (memLines === 0) out.push("  memory: no changes");
  const keys = r.firstSync ? ["copy-down", "copy-up", "identical", "hub-wins", "defer"] : ["pull", "push", "delete-local", "delete-remote", "conflict", "identical", "defer"];
  out.push(
    `counts: ${keys.map((k) => `${k}=${r.counts[k] ?? 0}`).join(" ")} excluded-bundled=${r.excluded.bundled} ` +
      `excluded-dot(local)=${r.excluded.dotLocal} excluded-dot(hub)=${r.excluded.dotHub ?? "n/a"}`,
  );
  return out;
}
