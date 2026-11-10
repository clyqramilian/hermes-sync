// Filesystem triggers for the client daemon (SPEC §4.4). Recursive fs.watch on memories/ and
// skills/ (supported on macOS and on Linux with Node 20). Only events for paths the allowlist
// would sync count; lock files, temp files (.hsync_*, .mem_*) and dot paths are ignored, so
// Hermes's own bookkeeping and hsync's atomic writes do not trigger cycles.
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { Logger } from "../log.js";
import { classifyPath } from "../paths.js";

export function isRelevantEvent(root: "memories" | "skills", filename: string | null): boolean {
  if (!filename) return true; // the platform did not say which file: be safe, run a cycle
  const rel = `${root}/${filename.split(path.sep).join("/")}`;
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  if (base.startsWith(".hsync_") || base.startsWith(".mem_")) return false;
  if (classifyPath(rel).kind !== "rejected") return true;
  // A directory event (e.g. a skill dir created or removed) arrives without a file inside it.
  return root === "skills" && classifyPath(`${rel}/SKILL.md`).kind !== "rejected" && !/\.[A-Za-z0-9]{1,8}$/.test(base);
}

export function watchHome(hermesHome: string, onChange: () => void, log: Logger): () => void {
  const watchers: FSWatcher[] = [];
  for (const root of ["memories", "skills"] as const) {
    try {
      const w = watch(path.join(hermesHome, root), { recursive: true, persistent: true }, (_event, filename) => {
        if (isRelevantEvent(root, filename === null ? null : String(filename))) onChange();
      });
      w.on("error", (e) => void log.warn("watch-error", { dir: root, error: (e as Error).message }));
      watchers.push(w);
    } catch (e) {
      // Missing dir or no recursive watch support: the 60 s interval still covers it.
      void log.warn("watch-unavailable", { dir: root, error: (e as Error).message });
    }
  }
  return () => {
    for (const w of watchers) w.close();
  };
}
