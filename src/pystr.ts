// Python str semantics that Hermes relies on. JS equivalents differ at the edges:
// String.prototype.trim() strips U+FEFF but not \x1c-\x1f or \x85; .length counts UTF-16 units;
// default string comparison orders by UTF-16 units rather than code points.

/** Characters for which Python's str.isspace() is true (what str.strip() with no args removes). */
const PY_WHITESPACE = new Set<number>([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

/** Python str.strip() with no arguments. None of these characters is astral, so UTF-16 indexing is safe. */
export function pyStrip(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && PY_WHITESPACE.has(s.charCodeAt(start))) start++;
  while (end > start && PY_WHITESPACE.has(s.charCodeAt(end - 1))) end--;
  return s.slice(start, end);
}

/** Python str.strip(chars): strip any of the given (BMP) characters from both ends. */
export function pyStripChars(s: string, chars: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && chars.includes(s.charAt(start))) start++;
  while (end > start && chars.includes(s.charAt(end - 1))) end--;
  return s.slice(start, end);
}

/** Python len(str): number of code points. */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** Python str[:n]: first n code points. */
export function codePointSlice(s: string, n: number): string {
  if (s.length <= n) return s; // fewer UTF-16 units than n means fewer code points too
  let out = "";
  let i = 0;
  for (const ch of s) {
    if (i++ >= n) break;
    out += ch;
  }
  return out;
}

/** Python str.splitlines() (no keepends). */
export function pySplitlines(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x0d) {
      out.push(cur);
      cur = "";
      if (s.charCodeAt(i + 1) === 0x0a) i++;
    } else if (
      c === 0x0a || c === 0x0b || c === 0x0c || c === 0x1c || c === 0x1d || c === 0x1e ||
      c === 0x85 || c === 0x2028 || c === 0x2029
    ) {
      out.push(cur);
      cur = "";
    } else {
      cur += s.charAt(i);
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/** Python's text-mode universal newlines on read: \r\n and lone \r become \n. */
export function universalNewlines(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

/** Python str comparison (code point order). Returns <0, 0, >0. */
export function pyCompare(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done || y.done) return x.done === y.done ? 0 : x.done ? -1 : 1;
    const cx = x.value.codePointAt(0)!;
    const cy = y.value.codePointAt(0)!;
    if (cx !== cy) return cx - cy;
  }
}

/** Python list comparison of string tuples (how PurePath orders paths: by parts). */
export function pyComparePartLists(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = pyCompare(a[i]!, b[i]!);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

/** Decode UTF-8 like Python's encoding="utf-8-sig": strip one leading BOM. */
export function decodeUtf8Sig(buf: Uint8Array, opts: { fatal: boolean }): string {
  const text = new TextDecoder("utf-8", { fatal: opts.fatal, ignoreBOM: true }).decode(buf);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
