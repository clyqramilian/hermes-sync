// Milestone 2 check: parse then serialize each given memory file and assert byte equality.
// Prints only sizes, entry counts, char counts and hashes, never contents (SPEC §12.2).
// Usage: node dist/src/scripts/roundtrip.js <file>...   (process substitution works: <(ssh host cat f))
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { charCount, parseMemoryFile, serializeEntries } from "../memory/format.js";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: roundtrip <memory-file>...");
  process.exit(2);
}
let failed = 0;
for (const f of files) {
  const buf = await readFile(f);
  const entries = parseMemoryFile(buf);
  const out = serializeEntries(entries);
  const same = out.equals(buf);
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex").slice(0, 16);
  console.log(
    `${same ? "OK  " : "FAIL"} ${f}: bytes=${buf.length} entries=${entries.length} chars=${charCount(entries)} ` +
      `in=${sha(buf)} out=${sha(out)}`,
  );
  if (!same) failed++;
}
process.exit(failed ? 1 : 0);
