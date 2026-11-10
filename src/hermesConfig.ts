// Read-only access to the memory limits in Hermes's config.yaml (SPEC §5.3, §12.4).
// Only the two scalar keys under the top-level `memory:` mapping are needed, so this is a narrow
// line reader rather than a YAML dependency. Anything unexpected falls back to Hermes's defaults.
import { readFile } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_LIMITS = { memory: 2200, user: 1375 } as const;
export type Limits = { memory: number; user: number };

export function parseMemoryLimits(yaml: string): Limits {
  const out: Limits = { ...DEFAULT_LIMITS };
  let inMemory = false;
  let indent = -1;
  for (const rawLine of yaml.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "");
    if (/^\s*(#.*)?$/.test(line)) continue;
    const lead = line.length - line.trimStart().length;
    if (lead === 0) {
      inMemory = /^memory\s*:\s*$/.test(line);
      indent = -1;
      continue;
    }
    if (!inMemory) continue;
    if (indent < 0) indent = lead;
    if (lead !== indent) continue; // nested deeper: not our keys
    const m = /^\s*(memory_char_limit|user_char_limit)\s*:\s*['"]?(\d+)['"]?\s*$/.exec(line);
    if (!m) continue;
    const n = Number(m[2]);
    if (Number.isSafeInteger(n) && n > 0) {
      if (m[1] === "memory_char_limit") out.memory = n;
      else out.user = n;
    }
  }
  return out;
}

export async function readMemoryLimits(hermesHome: string): Promise<Limits> {
  try {
    return parseMemoryLimits(await readFile(path.join(hermesHome, "config.yaml"), "utf8"));
  } catch {
    return { ...DEFAULT_LIMITS };
  }
}
