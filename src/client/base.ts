// Base snapshot (SPEC §4.1): hashes of every synced file as of the last successful sync, plus the
// sticky skill scope (§3.4). Authoritative for merge decisions only (§8.3).
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "../fsutil.js";
import type { BaseVer } from "./plan.js";

export const BASE_VERSION = 1;

export type Base = {
  version: number;
  skills: Record<string, BaseVer>;
  scopeDirs: string[];
  scopeLoose: string[];
  updatedAt: string;
};

export function basePath(baseDir: string): string {
  return path.join(baseDir, "skills.json");
}

/** null means "never synced": the first sync rules apply. */
export async function loadBase(baseDir: string): Promise<Base | null> {
  let raw: string;
  try {
    raw = await readFile(basePath(baseDir), "utf8");
  } catch {
    return null;
  }
  const b = JSON.parse(raw) as Base;
  if (b.version !== BASE_VERSION) throw new Error(`base snapshot version ${String(b.version)} is not ${BASE_VERSION}`);
  return b;
}

export async function saveBase(baseDir: string, b: Omit<Base, "version" | "updatedAt">): Promise<void> {
  const full: Base = { version: BASE_VERSION, ...b, updatedAt: new Date().toISOString() };
  await atomicWrite(basePath(baseDir), Buffer.from(JSON.stringify(full, null, 1) + "\n"), 0o600);
}

export async function resetBase(baseDir: string): Promise<void> {
  await rm(basePath(baseDir), { force: true });
}
