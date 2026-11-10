// sync.log: one line per event, paths and hashes only, never file contents (SPEC §8.1, §12.2).
// Rotates at 5 MB, keeping sync.log.1 .. sync.log.3.
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";

export const ROTATE_BYTES = 5 * 1024 * 1024;
export const KEEP = 3;

export type Logger = {
  info(event: string, fields?: Record<string, unknown>): Promise<void>;
  warn(event: string, fields?: Record<string, unknown>): Promise<void>;
};

function fmt(level: string, event: string, fields: Record<string, unknown> = {}): string {
  const parts = [new Date().toISOString(), level, event];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    const s = typeof v === "string" ? v : JSON.stringify(v);
    parts.push(`${k}=${/[\s"=]/.test(s) ? JSON.stringify(s) : s}`);
  }
  return parts.join(" ") + "\n";
}

export function fileLogger(logPath: string, opts: { echo?: boolean } = {}): Logger {
  let chain = Promise.resolve();
  const write = (line: string) => {
    chain = chain.then(async () => {
      try {
        await mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 });
        try {
          if ((await stat(logPath)).size + line.length > ROTATE_BYTES) {
            for (let i = KEEP - 1; i >= 1; i--) await rename(`${logPath}.${i}`, `${logPath}.${i + 1}`).catch(() => undefined);
            await rename(logPath, `${logPath}.1`);
          }
        } catch {
          // no log yet
        }
        await appendFile(logPath, line, { mode: 0o600 });
      } catch {
        // logging must never take the daemon down
      }
      if (opts.echo) process.stderr.write(line);
    });
    return chain;
  };
  return {
    info: (e, f) => write(fmt("INFO", e, f)),
    warn: (e, f) => write(fmt("WARN", e, f)),
  };
}

export const nullLogger: Logger = { info: async () => undefined, warn: async () => undefined };
