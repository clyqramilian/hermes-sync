// Hermes memory file format (SPEC §5.5, docs/DISCOVERY.md §1).
// Mirrors hermes-agent tools/memory_tool_store.py: read_text(encoding="utf-8-sig") (BOM stripped,
// universal newlines), split on the FULL delimiter, strip(), drop empties, dedup first-wins;
// write ENTRY_DELIMITER.join(entries) with no trailing newline.
import { createHash } from "node:crypto";
import { codePointLength, decodeUtf8Sig, pyStrip, universalNewlines } from "../pystr.js";

export const ENTRY_DELIMITER = "\n§\n";

export class MemoryDecodeError extends Error {}

/** Decode file bytes the way Hermes reads them. Invalid UTF-8 throws (Hermes refuses to write such a file). */
export function decodeMemory(buf: Uint8Array): string {
  let text: string;
  try {
    text = decodeUtf8Sig(buf, { fatal: true });
  } catch {
    throw new MemoryDecodeError("memory file is not valid UTF-8");
  }
  return universalNewlines(text);
}

/** Entries of a decoded memory file: stripped, non-empty, deduplicated in order (first occurrence wins). */
export function parseEntries(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(ENTRY_DELIMITER)) {
    const e = pyStrip(raw);
    if (e.length === 0 || seen.has(e)) continue;
    seen.add(e);
    out.push(e);
  }
  return out;
}

export function parseMemoryFile(buf: Uint8Array): string[] {
  return parseEntries(decodeMemory(buf));
}

/** Serialize exactly as Hermes writes: UTF-8, no BOM, no trailing newline. */
export function serializeEntries(entries: readonly string[]): Buffer {
  return Buffer.from(entries.join(ENTRY_DELIMITER), "utf8");
}

/** True when the bytes are what Hermes itself would write for their own entry list. */
export function isCanonical(buf: Uint8Array): boolean {
  try {
    return serializeEntries(parseMemoryFile(buf)).equals(Buffer.from(buf));
  } catch (e) {
    if (e instanceof MemoryDecodeError) return false;
    throw e;
  }
}

/** Hermes's budget measure: len(ENTRY_DELIMITER.join(entries)) in code points. */
export function charCount(entries: readonly string[]): number {
  return codePointLength(entries.join(ENTRY_DELIMITER));
}

/** Longest single entry in code points (Hermes treats an entry longer than the whole limit as drift). */
export function maxEntryChars(entries: readonly string[]): number {
  let m = 0;
  for (const e of entries) m = Math.max(m, codePointLength(e));
  return m;
}

/** Stable key of an entry (SPEC §5.1). */
export function entryKey(entry: string): string {
  return createHash("sha256").update(entry, "utf8").digest("hex");
}
