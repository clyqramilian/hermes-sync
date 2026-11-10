import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  charCount, decodeMemory, ENTRY_DELIMITER, entryKey, isCanonical, MemoryDecodeError, maxEntryChars,
  parseEntries, parseMemoryFile, serializeEntries,
} from "../src/memory/format.js";
import { pyStrip, pySplitlines } from "../src/pystr.js";
import { findHermes, HERMES_SKIP, runHermesPy } from "./hermes-runtime.js";

const enc = (s: string) => Buffer.from(s, "utf8");

// Inputs chosen to hit every difference between Python and JS string handling we know of.
const FIXTURES: Record<string, Buffer> = {
  canonical: enc("First entry.\nSecond line.\n§\nSecond entry\n\nwith a blank line.\n§\nThird"),
  single: enc("Only entry"),
  empty: enc(""),
  bom: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), enc("A\n§\nB")]),
  doubleBom: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), enc("A\n§\nB")]),
  trailingNewline: enc("A\n§\nB\n"),
  blankAroundDelim: enc("A\n\n§\n\nB"),
  crlf: enc("A\r\n§\r\nB\r\nmore"),
  loneCr: enc("A\r§\rB"),
  duplicates: enc("A\n§\nB\n§\nA\n§\nC"),
  emptyEntries: enc("\n§\n\n§\nA\n§\n   \n§\nB\n§\n"),
  bareSectionSign: enc("Price § 5 stays inside\n§\nnext"),
  sectionSignLine: enc("A\n §\nB"),
  pyOnlyWhitespace: enc("\u001c\u001dA\u0085\n§\nB\u001f"),
  jsOnlyWhitespace: enc("﻿A\n§\nB﻿"),
  nbsp: enc(" A \n§\n　B"),
  astral: enc("emoji 😀 entry\n§\n𝔘𝔫𝔦𝔠𝔬𝔡𝔢"),
  nfdAccents: enc("Café\n§\nnaïve"),
  tabs: enc("\tA\t\n§\n\tB"),
};

describe("memory format", () => {
  test("canonical file round-trips byte-identically", () => {
    const b = FIXTURES.canonical!;
    assert.deepEqual(parseMemoryFile(b), ["First entry.\nSecond line.", "Second entry\n\nwith a blank line.", "Third"]);
    assert.ok(serializeEntries(parseMemoryFile(b)).equals(b));
    assert.equal(isCanonical(b), true);
  });

  test("no trailing newline and no BOM on output", () => {
    const out = serializeEntries(["A", "B"]);
    assert.equal(out.toString("utf8"), "A\n§\nB");
    assert.notEqual(out[0], 0xef);
  });

  test("non-canonical layouts parse but are not canonical", () => {
    for (const k of ["bom", "trailingNewline", "blankAroundDelim", "crlf", "duplicates", "emptyEntries"]) {
      assert.equal(isCanonical(FIXTURES[k]!), false, k);
    }
    assert.deepEqual(parseMemoryFile(FIXTURES.bom!), ["A", "B"]);
    assert.deepEqual(parseMemoryFile(FIXTURES.crlf!), ["A", "B\nmore"]);
    assert.deepEqual(parseMemoryFile(FIXTURES.duplicates!), ["A", "B", "C"]);
  });

  test("a bare § inside an entry survives; split is on the full delimiter", () => {
    assert.deepEqual(parseMemoryFile(FIXTURES.bareSectionSign!), ["Price § 5 stays inside", "next"]);
    assert.deepEqual(parseMemoryFile(FIXTURES.sectionSignLine!), ["A\n §\nB"]);
  });

  test("strip follows Python, not JS trim", () => {
    assert.equal(pyStrip("\u001cA\u0085"), "A");
    assert.equal(pyStrip("﻿A﻿"), "﻿A﻿");
    assert.notEqual("﻿A".trim(), pyStrip("﻿A"));
  });

  test("chars are code points, not UTF-16 units or bytes", () => {
    const entries = parseMemoryFile(FIXTURES.astral!);
    const joined = entries.join(ENTRY_DELIMITER);
    assert.equal(charCount(entries), [...joined].length);
    assert.ok(charCount(entries) < joined.length);
    assert.ok(charCount(entries) < Buffer.byteLength(joined));
    assert.equal(maxEntryChars(["😀😀", "abc"]), 3);
  });

  test("invalid UTF-8 is refused, never guessed", () => {
    assert.throws(() => decodeMemory(Buffer.from([0x41, 0xff, 0x42])), MemoryDecodeError);
    assert.equal(isCanonical(Buffer.from([0xff])), false);
  });

  test("entry key is sha256 of the trimmed text", () => {
    assert.equal(entryKey("A"), "559aead08264d5795d3909718cdd05abd49572e84fe55590eef31a88a08fdffd");
    assert.equal(parseEntries("  A  \n§\nB").map(entryKey)[0], entryKey("A"));
  });

  test("splitlines follows Python", () => {
    assert.deepEqual(pySplitlines("a\r\nb\rc\nd e\u0085f\n"), ["a", "b", "c", "d", "e", "f"]);
    assert.deepEqual(pySplitlines(""), []);
  });
});

describe("memory format parity with Hermes MemoryStore", () => {
  const rt = findHermes();
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hsync-fmt-"));
  });
  after(async () => rm(dir, { recursive: true, force: true }));

  test("parse and write match Hermes for every fixture", { skip: rt ? false : HERMES_SKIP }, async () => {
    const names = Object.keys(FIXTURES);
    for (const n of names) await writeFile(path.join(dir, `${n}.md`), FIXTURES[n]!);
    // Hermes reads with _read_raw_checked, parses+dedups like _mutate, and writes with _write_file.
    const results = await runHermesPy<{ name: string; entries: string[]; written: string }>(rt!, `
from pathlib import Path
from tools.memory_tool_store import MemoryStore
d = Path(sys.argv[1])
for name in sys.argv[2:]:
    raw, ok = MemoryStore._read_raw_checked(d / (name + ".md"))
    assert ok, name
    entries = list(dict.fromkeys(MemoryStore._parse_entries(raw)))
    out = d / (name + ".out")
    MemoryStore._write_file(out, entries)
    say({"name": name, "entries": entries, "written": out.read_bytes().hex()})
`, [dir, ...names]);
    assert.equal(results.length, names.length);
    for (const r of results) {
      const buf = FIXTURES[r.name]!;
      assert.deepEqual(parseMemoryFile(buf), r.entries, `entries differ for ${r.name}`);
      assert.equal(serializeEntries(parseMemoryFile(buf)).toString("hex"), r.written, `bytes differ for ${r.name}`);
    }
  });
});

describe("round-trip of real memory files", () => {
  const extra = (process.env.HSYNC_ROUNDTRIP_FILES ?? "").split(path.delimiter).filter(Boolean);
  const local = ["MEMORY.md", "USER.md"].map((f) => path.join(os.homedir(), ".hermes", "memories", f)).filter(existsSync);
  const files = [...local, ...extra];
  if (files.length === 0) {
    test("no memory files on this machine", { skip: "no ~/.hermes/memories files; use npm run roundtrip with ssh for pelle" }, () => {});
  }
  for (const f of files) {
    test(`byte-identical: ${f}`, async () => {
      const buf = await readFile(f);
      assert.ok(serializeEntries(parseMemoryFile(buf)).equals(buf));
    });
  }
});
