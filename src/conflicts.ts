// Conflict ledger (SPEC §9): every file parked under conflicts/ has an entry here. Alerts
// (status counts, NEEDS_ATTENTION) count only entries that are real problems and still open:
//   kind "conflict"    a skills conflict from a normal cycle          -> counts as conflicts
//   kind "over-limit"  a memory merge that would exceed the limit      -> counts as overLimit
//   kind "first-sync"  hub-wins loser of the first sync (expected)     -> info, never counts
// An entry stops counting when acknowledged (`hsync conflicts --ack`), resolved (a later merge
// fit, or the candidate was applied/superseded), or when its file was deleted. Files stay on disk.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "./fsutil.js";

export type ConflictKind = "conflict" | "over-limit" | "first-sync";

export type ConflictEntry = {
  id: string;
  kind: ConflictKind;
  /** The synced path it concerns, e.g. "skills/x/SKILL.md" or "memories/MEMORY.md". */
  path: string;
  /** The parked file, relative to the conflicts dir. */
  file: string;
  /** Whose version the file holds (conflict/first-sync) or the client that made the candidate. */
  host: string;
  at: string;
  acked: boolean;
  resolved: boolean;
  /** over-limit only: what the candidate was merged from, so it can be applied safely. */
  localSha?: string;
  remoteSha?: string;
  candidateSha?: string;
  chars?: number;
  limit?: number;
};

export function conflictId(file: string): string {
  return createHash("sha256").update(file).digest("hex").slice(0, 10);
}

export class Ledger {
  private entries: ConflictEntry[] = [];
  private constructor(private readonly ledgerPath: string, private readonly conflictsDir: string) {}

  static path(stateDir: string): string {
    return path.join(stateDir, "conflicts.json");
  }

  /** Load, adopting any parked file that has no entry (e.g. from before the ledger existed) as open. */
  static async load(stateDir: string, conflictsDir: string): Promise<Ledger> {
    const l = new Ledger(Ledger.path(stateDir), conflictsDir);
    try {
      l.entries = (JSON.parse(await readFile(l.ledgerPath, "utf8")) as { entries: ConflictEntry[] }).entries;
    } catch {
      l.entries = [];
    }
    const known = new Set(l.entries.map((e) => e.file));
    for (const file of await listFiles(conflictsDir)) {
      if (known.has(file)) continue;
      const st = await stat(path.join(conflictsDir, file)).catch(() => null);
      const memory = file.startsWith("memories/");
      l.entries.push({
        id: conflictId(file), kind: memory ? "over-limit" : "conflict",
        path: memory ? `memories/${file.split("/")[1]!.replace(/(\.first-sync)?-.*$/, "").replace(/\.md-\d+\.md$/, ".md")}` : file.replace(/\.conflict-[^/]*$/, ""),
        file, host: "unknown", at: new Date(st?.mtimeMs ?? Date.now()).toISOString(), acked: false, resolved: false,
      });
    }
    return l;
  }

  async save(): Promise<void> {
    await atomicWrite(this.ledgerPath, Buffer.from(JSON.stringify({ entries: this.entries }, null, 2) + "\n"), 0o600);
  }

  add(e: Omit<ConflictEntry, "id" | "acked" | "resolved">): ConflictEntry {
    const full: ConflictEntry = { ...e, id: conflictId(e.file), acked: false, resolved: false };
    this.entries = this.entries.filter((x) => x.id !== full.id);
    this.entries.push(full);
    return full;
  }

  remove(file: string): void {
    this.entries = this.entries.filter((e) => e.file !== file);
  }

  list(): ConflictEntry[] {
    return [...this.entries];
  }

  get(id: string): ConflictEntry | undefined {
    return this.entries.find((e) => e.id === id || e.id.startsWith(id));
  }

  /** True if the entry counts toward alerts right now. */
  isOpen(e: ConflictEntry): boolean {
    return e.kind !== "first-sync" && !e.acked && !e.resolved && existsSync(path.join(this.conflictsDir, ...e.file.split("/")));
  }

  /** Acknowledge one entry (id or unique id prefix) or every open one. Returns how many changed. */
  ack(which: string): number {
    if (which === "all") {
      let n = 0;
      for (const e of this.entries) if (!e.acked && this.isOpen(e)) (e.acked = true), n++;
      return n;
    }
    const matches = this.entries.filter((e) => e.id === which || e.id.startsWith(which));
    if (matches.length !== 1) throw new Error(matches.length ? `id "${which}" is ambiguous` : `no conflict with id "${which}"`);
    if (matches[0]!.acked) return 0;
    matches[0]!.acked = true;
    return 1;
  }

  /** Mark matching unresolved entries resolved (e.g. over-limit candidates once a merge fits). */
  resolveWhere(pred: (e: ConflictEntry) => boolean): number {
    let n = 0;
    for (const e of this.entries) if (!e.resolved && pred(e)) (e.resolved = true), n++;
    return n;
  }

  counts(): { conflicts: number; overLimit: number; info: number } {
    let conflicts = 0;
    let overLimit = 0;
    let info = 0;
    for (const e of this.entries) {
      if (e.kind === "first-sync") info++;
      else if (this.isOpen(e)) e.kind === "over-limit" ? overLimit++ : conflicts++;
    }
    return { conflicts, overLimit, info };
  }
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string, rel: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory()) await walk(path.join(d, e.name), `${rel}${e.name}/`);
      else out.push(`${rel}${e.name}`);
    }
  }
  await walk(dir, "");
  return out.sort();
}
