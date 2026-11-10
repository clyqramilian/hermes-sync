// Node side of the memory lock helper (SPEC §5.4). Node has no flock(2), so a bundled python3
// helper holds Hermes's lock for one read-merge-rename session.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

export const HELPER_PATH = fileURLToPath(new URL("./memlock.py", import.meta.url));
export const DEFAULT_LOCK_TIMEOUT_MS = 5000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 5000;

export class PythonMissingError extends Error {
  constructor(python: string) {
    super(`hsync needs python3 for memory file locking, but "${python}" was not found. Install python3 or set the path in config.json.`);
  }
}

export type LockOptions = { python?: string; lockTimeoutMs?: number; commandTimeoutMs?: number };

/** Why a session ended without writing. All of these mean "skip this file quietly this cycle". */
export type SkipReason = "lock-timeout" | "sha-mismatch" | "command-timeout" | "helper-error";

export type LockSession = {
  exists: boolean;
  sha256: string;
  content: Buffer;
  /** Atomically replace the file with `data` (mode 0600). Ends the session. */
  commit(data: Uint8Array): Promise<{ ok: true } | { ok: false; reason: SkipReason }>;
  /** Release the lock without writing. Ends the session. */
  abort(): Promise<void>;
};

type Header = { ok: boolean; error?: string; exists?: boolean; size?: number; sha256?: string; result?: string };

/** Reads newline-terminated JSON headers and fixed-size payloads from the helper's stdout. */
class FrameReader {
  private buf = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  private ended = false;

  constructor(stream: Readable) {
    stream.on("data", (c: Buffer) => {
      this.buf = Buffer.concat([this.buf, c]);
      this.wake();
    });
    stream.on("end", () => {
      this.ended = true;
      this.wake();
    });
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private wait(): Promise<void> {
    return new Promise((r) => this.waiters.push(r));
  }

  async line(): Promise<Header | null> {
    for (;;) {
      const i = this.buf.indexOf(0x0a);
      if (i >= 0) {
        const l = this.buf.subarray(0, i).toString("utf8");
        this.buf = this.buf.subarray(i + 1);
        try {
          return JSON.parse(l) as Header;
        } catch {
          return null;
        }
      }
      if (this.ended) return null;
      await this.wait();
    }
  }

  async bytes(n: number): Promise<Buffer | null> {
    while (this.buf.length < n) {
      if (this.ended) return null;
      await this.wait();
    }
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }
}

function skipReason(error: string | undefined): SkipReason {
  return error === "lock-timeout" || error === "sha-mismatch" || error === "command-timeout" ? error : "helper-error";
}

/**
 * Lock `target` (an absolute memory file path) the way Hermes does and read it. Resolves to a
 * session, or to a skip reason if the lock could not be taken within the timeout. Never blocks
 * Hermes for longer than lockTimeout + commandTimeout.
 */
export async function openMemoryLock(
  target: string,
  opts: LockOptions = {},
): Promise<{ ok: true; session: LockSession } | { ok: false; reason: SkipReason }> {
  const python = opts.python ?? "python3";
  const lockS = (opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS) / 1000;
  const cmdS = (opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS) / 1000;

  let child: ChildProcessByStdio<Writable, Readable, null>;
  try {
    child = spawn(python, ["-I", "-B", HELPER_PATH, target, String(lockS), String(cmdS)], {
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch {
    throw new PythonMissingError(python);
  }
  const spawnError = new Promise<never>((_, rej) =>
    child.once("error", (e: NodeJS.ErrnoException) => rej(e.code === "ENOENT" ? new PythonMissingError(python) : e)),
  );
  spawnError.catch(() => undefined);
  // After a helper-side timeout the pipe is closed; the EPIPE is expected and the result line says why.
  child.stdin.on("error", () => undefined);
  const exited = new Promise<void>((r) => child.once("close", () => r()));
  const reader = new FrameReader(child.stdout);

  const head = await Promise.race([reader.line(), spawnError]);
  if (!head || !head.ok) {
    child.stdin.end();
    await exited;
    return { ok: false, reason: skipReason(head?.error) };
  }
  const size = head.size ?? 0;
  const content = size > 0 ? await reader.bytes(size) : Buffer.alloc(0);
  if (content === null) {
    child.kill();
    await exited;
    return { ok: false, reason: "helper-error" };
  }
  const sha = head.sha256 ?? "absent";
  let done = false;

  const finish = async (cmd: string): Promise<Header | null> => {
    done = true;
    child.stdin.write(cmd + "\n");
    child.stdin.end();
    const r = await reader.line();
    await exited;
    return r;
  };

  const session: LockSession = {
    exists: head.exists === true,
    sha256: sha,
    content,
    async commit(data) {
      if (done) throw new Error("lock session already finished");
      const tmp = path.join(path.dirname(target), `.hsync_${path.basename(target)}.${randomBytes(6).toString("hex")}`);
      try {
        await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
      } catch (e) {
        await finish("abort");
        throw e;
      }
      const r = await finish(`commit ${tmp} ${sha}`);
      if (r?.ok && r.result === "committed") return { ok: true };
      await unlink(tmp).catch(() => undefined);
      return { ok: false, reason: skipReason(r?.error) };
    },
    async abort() {
      if (done) return;
      await finish("abort");
    },
  };
  return { ok: true, session };
}
