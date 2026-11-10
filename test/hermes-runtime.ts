// Runs Hermes's own Python (its real functions, not our copies) for parity and lock-interop tests.
// Always against a throwaway HERMES_HOME, never the user's ~/.hermes. Tests skip when Hermes is absent.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type HermesRuntime = { python: string; agent: string; home: string };

/** HSYNC_HERMES_PYTHON / HSYNC_HERMES_AGENT, else the newest ~/.hermes/tools/python-3*\/bin/python3. */
export function findHermes(): HermesRuntime | null {
  const agent = process.env.HSYNC_HERMES_AGENT ?? path.join(os.homedir(), ".hermes", "hermes-agent");
  let python = process.env.HSYNC_HERMES_PYTHON;
  if (!python) {
    const tools = path.join(os.homedir(), ".hermes", "tools");
    try {
      const cands = readdirSync(tools).filter((d) => d.startsWith("python-3")).sort().reverse();
      for (const c of cands) {
        const p = path.join(tools, c, "bin", "python3");
        if (existsSync(p)) {
          python = p;
          break;
        }
      }
    } catch {
      // no tools dir
    }
  }
  if (!python || !existsSync(python) || !existsSync(path.join(agent, "tools", "memory_tool_store.py"))) return null;
  // Persistent so Hermes's bootstrap installs its Python deps once, not per test run.
  const home = path.join(os.tmpdir(), "hsync-test-hermes-home");
  mkdirSync(home, { recursive: true });
  return { python, agent, home };
}

export const HERMES_SKIP = "Hermes runtime not found (set HSYNC_HERMES_PYTHON and HSYNC_HERMES_AGENT)";

/**
 * Spawn Hermes's interpreter with its bootstrap loaded. The script talks back with lines prefixed
 * "@@" (bootstrap may print progress on stdout). Returns the child and a stream of "@@" payloads.
 */
export function spawnHermesPy(rt: HermesRuntime, code: string, args: string[] = []) {
  const prelude =
    `import os, sys, json\nsys.path.insert(0, ${JSON.stringify(rt.agent)})\nimport hermes_bootstrap\n` +
    `def say(obj):\n    print("@@" + json.dumps(obj), flush=True)\n`;
  const child = spawn(rt.python, ["-I", "-B", "-c", prelude + code, ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.homedir(), HERMES_HOME: rt.home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const messages: unknown[] = [];
  const waiters: Array<() => void> = [];
  let buf = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => {
    buf += c;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.startsWith("@@")) {
        messages.push(JSON.parse(line.slice(2)));
        waiters.splice(0).forEach((w) => w());
      }
    }
  });
  child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
  const exit = new Promise<number>((r) => child.once("close", (code) => r(code ?? -1)));
  exit.then(() => waiters.splice(0).forEach((w) => w()));
  let exited = false;
  exit.then(() => (exited = true));

  async function next<T = unknown>(timeoutMs = 120_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (messages.length === 0) {
      if (exited) throw new Error(`hermes python exited without a message; stderr:\n${stderr.slice(-2000)}`);
      if (Date.now() > deadline) throw new Error("timed out waiting for hermes python");
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 200);
      });
    }
    return messages.shift() as T;
  }
  return { child, next, exit, stderr: () => stderr };
}

/** Run a script to completion and return all "@@" messages. */
export async function runHermesPy<T = unknown>(rt: HermesRuntime, code: string, args: string[] = []): Promise<T[]> {
  const h = spawnHermesPy(rt, code, args);
  const out: T[] = [];
  const code_ = await h.exit;
  for (;;) {
    try {
      out.push(await h.next<T>(1));
    } catch {
      break;
    }
  }
  if (code_ !== 0) throw new Error(`hermes python failed (${code_}):\n${h.stderr().slice(-2000)}`);
  return out;
}
