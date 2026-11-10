// Entry-level three-way merge of memory files (SPEC §5.2). Pure and symmetric:
// merge(base, a, b) and merge(base, b, a) return the same list, so both machines compute the same
// bytes and never ping-pong.
//
//   - one side unchanged since base (same entries, same order): take the other side verbatim;
//   - otherwise: surviving base entries in base order, then entries added on either side sorted by
//     sha256 hex. An entry removed on either side is gone. An edit is remove + add, so two
//     different edits of one entry both survive (and are reported as near-duplicates).
import { entryKey } from "./format.js";

function sameList(x: readonly string[], y: readonly string[]): boolean {
  return x.length === y.length && x.every((e, i) => e === y[i]);
}

export type MergeResult = {
  entries: string[];
  added: string[];
  removed: string[];
  /** Pairs (one added on each side) whose normalized text similarity is above 0.8. */
  nearDuplicates: Array<[string, string]>;
};

export function mergeEntries(base: readonly string[], a: readonly string[], b: readonly string[]): MergeResult {
  const baseSet = new Set(base);
  const aSet = new Set(a);
  const bSet = new Set(b);
  const addedA = a.filter((e) => !baseSet.has(e));
  const addedB = b.filter((e) => !baseSet.has(e));
  const removed = base.filter((e) => !aSet.has(e) || !bSet.has(e));
  const nearDuplicates = findNearDuplicates(addedA.filter((e) => !bSet.has(e)), addedB.filter((e) => !aSet.has(e)));

  let entries: string[];
  if (sameList(a, b)) entries = [...a];
  else if (sameList(a, base)) entries = [...b];
  else if (sameList(b, base)) entries = [...a];
  else {
    const removedSet = new Set(removed);
    const surviving = base.filter((e) => !removedSet.has(e));
    const added = [...new Set([...addedA, ...addedB])].sort((x, y) => {
      const kx = entryKey(x);
      const ky = entryKey(y);
      return kx < ky ? -1 : kx > ky ? 1 : 0;
    });
    entries = [...new Set([...surviving, ...added])];
  }
  const added = [...new Set([...addedA, ...addedB])].filter((e) => entries.includes(e));
  return { entries, added, removed, nearDuplicates };
}

/** Lowercased, whitespace-collapsed text. */
export function normalizeForSimilarity(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Sørensen–Dice coefficient over character bigrams of the normalized texts (0..1). */
export function similarity(x: string, y: string): number {
  const a = normalizeForSimilarity(x);
  const b = normalizeForSimilarity(y);
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const ga = grams(a);
  const gb = grams(b);
  let overlap = 0;
  for (const [g, n] of ga) overlap += Math.min(n, gb.get(g) ?? 0);
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

export function findNearDuplicates(fromA: readonly string[], fromB: readonly string[], threshold = 0.8): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const x of fromA) for (const y of fromB) if (x !== y && similarity(x, y) > threshold) out.push([x, y]);
  return out;
}
