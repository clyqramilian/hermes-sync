#!/usr/bin/env node
// hsync command line (SPEC §10). Global flags apply to every command:
//   --state-dir <dir>          default ~/.hermes-sync
//   --hermes-home <dir>        overrides config.json hermesHome (every read, write and lock follows it)
//   --bundled-skills-dir <dir> overrides <hermesHome>/hermes-agent/skills
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  ConfigError, configPath, defaultStateDir, loadSettings, SCHEMA_VERSION, writeConfig, type ConfigFile, type Overrides,
} from "./config.js";
import { fileLogger, type Logger } from "./log.js";
import { BindError, listenWithRetry } from "./hub/net.js";
import { ClientDaemon, tcpProbe } from "./client/daemon.js";
import { watchHome } from "./client/watch.js";
import { serviceFile, stableNodePath, type ServiceSpec } from "./service.js";
import { cleanHistory, createHubServer } from "./hub/server.js";
import { HubState } from "./hub/state.js";
import { CachedWhois, TailscaleCliWhois } from "./hub/whois.js";
import { CycleBusy, FirstSyncRequired, reportStatus, runCycle } from "./client/cycle.js";
import { HubClient, HubError, HubUnreachableError } from "./client/hub.js";
import { ApplyError, applyCandidate, describeEntry } from "./client/conflictsCmd.js";
import { conflictId, Ledger } from "./conflicts.js";
import { loadBase } from "./client/base.js";
import { acquireCycleLock } from "./client/cycle.js";
import { listSnapshots, RestoreError, restoreSnapshot } from "./restore.js";

const BOOL_FLAGS = new Set(["json", "force", "dry-run", "first-sync", "help", "service", "list", "list-identical"]);

type Args = { cmd: string | undefined; flags: Record<string, string | true>; rest: string[] };

export function parseArgs(argv: string[]): Args {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      rest.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const k = a.slice(2, eq < 0 ? undefined : eq);
    if (eq >= 0) flags[k] = a.slice(eq + 1);
    else if (BOOL_FLAGS.has(k)) flags[k] = true;
    else {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`--${k} needs a value`);
      flags[k] = v;
      i++;
    }
  }
  return { cmd: rest.shift(), flags, rest };
}

class UsageError extends Error {}

function str(flags: Args["flags"], k: string): string | undefined {
  const v = flags[k];
  return typeof v === "string" ? v : undefined;
}

function overrides(flags: Args["flags"]): Overrides {
  return { stateDir: str(flags, "state-dir"), hermesHome: str(flags, "hermes-home"), bundledSkillsDir: str(flags, "bundled-skills-dir") };
}

const USAGE = `usage: hsync <command> [flags]

  init --role hub [--allowed-login <tailnet login>] [--allowed-nodes a,b] [--bind <tailscale ip>] [--port n]
  init --role client --hub <url>          (reads the hub's token from stdin)
  serve [--bind <ip>] [--port n] [--tailscale-bin <path>] [--service]
  client [--service]                       (the client daemon: cycles on start, file changes, every 60 s, wake)
  install-service [--name <unit/label>] [--force]   (writes the systemd unit / launchd plist; starts nothing)
  status [--json]
  conflicts [--json] | conflicts --ack <id|all> | conflicts --apply <id>
  once [--dry-run [--json] [--list-identical]] [--first-sync]   (one cycle; first sync needs a reviewed dry-run)
  restore --list [path] | restore <history-file> [--dry-run]

global: --state-dir <dir> (default ~/.hermes-sync)  --hermes-home <dir>  --bundled-skills-dir <dir>`;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function cmdInit(a: Args): Promise<number> {
  const role = str(a.flags, "role");
  if (role !== "hub" && role !== "client") throw new UsageError("init needs --role hub|client");
  const stateDir = path.resolve(str(a.flags, "state-dir") ?? defaultStateDir());
  if (existsSync(configPath(stateDir)) && a.flags.force !== true) {
    console.error(`${configPath(stateDir)} already exists; pass --force to replace it`);
    return 1;
  }
  const hermesHome = path.resolve(str(a.flags, "hermes-home") ?? path.join(os.homedir(), ".hermes"));
  const cfg: ConfigFile = { schemaVersion: SCHEMA_VERSION, role, hermesHome };
  const port = str(a.flags, "port");
  if (port) cfg.port = Number(port);
  if (str(a.flags, "python")) cfg.python = str(a.flags, "python");
  if (str(a.flags, "bundled-skills-dir")) cfg.bundledSkillsDir = path.resolve(str(a.flags, "bundled-skills-dir")!);
  let token: string;

  if (role === "hub") {
    let login = str(a.flags, "allowed-login");
    if (!login) {
      if (!process.stdin.isTTY) throw new UsageError("init --role hub needs --allowed-login when stdin is not a terminal");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      login = (await rl.question("Tailnet login allowed to connect (UserProfile.LoginName, e.g. you@gmail.com): ")).trim();
      rl.close();
    }
    if (!login) throw new UsageError("an allowed tailnet login is required");
    cfg.allowedTailnetLogin = login;
    const nodes = str(a.flags, "allowed-nodes");
    if (nodes) cfg.allowedNodes = nodes.split(",").map((n) => n.trim()).filter(Boolean);
    if (str(a.flags, "bind")) cfg.bind = str(a.flags, "bind");
    if (str(a.flags, "tailscale-bin")) cfg.tailscaleBin = str(a.flags, "tailscale-bin");
    token = randomBytes(32).toString("base64url");
  } else {
    const hub = str(a.flags, "hub");
    if (!hub) throw new UsageError("init --role client needs --hub <url>");
    try {
      new URL(hub);
    } catch {
      throw new UsageError(`--hub ${hub} is not a URL`);
    }
    cfg.hubUrl = hub.replace(/\/+$/, "");
    if (process.stdin.isTTY) console.error("paste the hub's token, then press Ctrl-D:");
    token = (await readStdin()).trim();
    if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new UsageError("token on stdin is missing or malformed");
  }

  await writeConfig(stateDir, cfg);
  await writeFile(path.join(stateDir, "token"), token + "\n", { mode: 0o600 });
  console.log(`wrote ${configPath(stateDir)} and ${path.join(stateDir, "token")} (mode 0600)`);
  if (role === "hub") {
    console.log(`to set up the client, run on it:\n  ssh <this host> cat ${path.join(stateDir, "token")} | hsync init --role client --hub http://<tailscale name>:${cfg.port ?? 47821}`);
  }
  return 0;
}

async function readToken(tokenPath: string): Promise<string> {
  const st = await stat(tokenPath).catch(() => null);
  if (!st) throw new ConfigError(`no token at ${tokenPath}; run "hsync init" first`);
  if (st.mode & 0o077) throw new ConfigError(`${tokenPath} is readable by others (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`);
  const t = (await readFile(tokenPath, "utf8")).trim();
  if (!t) throw new ConfigError(`${tokenPath} is empty`);
  return t;
}

function checkPython(python: string): void {
  const r = spawnSync(python, ["-I", "-c", "import fcntl, sys; assert sys.version_info >= (3, 9)"], { stdio: "ignore" });
  if (r.error || r.status !== 0) {
    throw new ConfigError(`hsync needs python3 (3.9+) for memory file locking; "${python}" is missing or too old. Install it or set "python" in config.json.`);
  }
}

function checkHermesHome(home: string): void {
  let ok = false;
  try {
    ok = statSync(home).isDirectory() && (existsSync(path.join(home, "memories")) || existsSync(path.join(home, "skills")));
  } catch {
    ok = false;
  }
  if (!ok) throw new ConfigError(`${home} does not look like a Hermes home (no memories/ or skills/); check --hermes-home`);
}

/** In --service mode nothing is echoed; a crash is logged to sync.log before exiting non-zero. */
function serviceMode(a: Args, logger: Logger): boolean {
  const service = a.flags.service === true;
  if (service) {
    const die = (kind: string) => (e: unknown) => {
      void logger.warn(kind, { error: String((e as Error)?.stack ?? e).slice(0, 2000) }).finally(() => process.exit(1));
    };
    process.on("uncaughtException", die("crash"));
    process.on("unhandledRejection", die("crash"));
  }
  return service;
}

async function cmdServe(a: Args): Promise<number> {
  const s = await loadSettings(overrides(a.flags));
  if (s.role !== "hub") throw new ConfigError(`this state dir is configured as ${s.role}; "serve" runs on the hub`);
  if (!s.allowedTailnetLogin) throw new ConfigError(`config.json has no allowedTailnetLogin; re-run "hsync init --role hub"`);
  const logger = fileLogger(s.logPath, { echo: a.flags.service !== true });
  serviceMode(a, logger);
  const tailscaleBin = str(a.flags, "tailscale-bin") ?? s.tailscaleBin ?? "tailscale";
  const port = Number(str(a.flags, "port") ?? s.port);
  checkHermesHome(s.hermesHome);
  checkPython(s.python ?? "python3");
  const token = await readToken(s.tokenPath);
  const state = new HubState(s);
  const removed = await cleanHistory(s.historyDir);
  if (removed) await logger.info("history-cleanup", { removed });

  const server = createHubServer({ settings: s, token, whois: new CachedWhois(new TailscaleCliWhois(tailscaleBin)), logger });
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    stopping = true;
    clearInterval(timer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // Waits for the Tailscale address when started before tailscaled (boot, restarts).
  const { bind, port: actualPort } = await listenWithRetry(server, str(a.flags, "bind") ?? s.bind, port, logger, { shouldStop: () => stopping });
  await logger.info("serve", { bind, port: actualPort, hermesHome: s.hermesHome, stateDir: s.stateDir, tailscale: tailscaleBin });
  if (a.flags.service !== true) console.log(`hsync hub listening on http://${bind.includes(":") ? `[${bind}]` : bind}:${actualPort}`);

  const tick = async () => {
    await state.heartbeat();
    await state.pruneTombstones();
    await state.refreshNeedsAttention();
  };
  await tick();
  timer = setInterval(() => void tick(), 60_000);
  return new Promise<number>(() => undefined); // runs until signalled
}

async function cmdClient(a: Args): Promise<number> {
  const s = await loadSettings(overrides(a.flags));
  if (s.role !== "client") throw new ConfigError(`this state dir is configured as ${s.role}; "client" runs on the client`);
  const logger = fileLogger(s.logPath, { echo: a.flags.service !== true });
  serviceMode(a, logger);
  checkHermesHome(s.hermesHome);
  checkPython(s.python ?? "python3");
  const hub = new HubClient(s.hubUrl!, await readToken(s.tokenPath));
  const releasePid = await acquireDaemonLock(s.stateDir);
  const removed = await cleanHistory(s.historyDir);
  if (removed) await logger.info("history-cleanup", { removed });

  const daemon = new ClientDaemon({
    cycle: () => runCycle(s, { hub, logger, quietNoop: true }),
    probe: tcpProbe(s.hubUrl!),
    report: async (patch) => {
      await reportStatus(s, patch.hubReachable === false ? null : hub, patch);
    },
    log: logger,
  });
  await logger.info("client", { hub: s.hubUrl, hermesHome: s.hermesHome, stateDir: s.stateDir, pid: process.pid });
  const unwatch = watchHome(s.hermesHome, () => daemon.fsEvent(), logger);
  daemon.start();
  const stop = async () => {
    unwatch();
    await daemon.stop();
    await logger.info("client-stopped", {});
    await releasePid();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
  return new Promise<number>(() => undefined);
}

/** One `hsync client` per state dir. */
async function acquireDaemonLock(stateDir: string): Promise<() => Promise<void>> {
  const p = path.join(stateDir, "client.pid");
  const other = Number(await readFile(p, "utf8").catch(() => "0"));
  if (other > 0 && other !== process.pid) {
    let alive = false;
    try {
      process.kill(other, 0);
      alive = true;
    } catch {
      alive = false;
    }
    if (alive) throw new ConfigError(`another hsync client is running for ${stateDir} (pid ${other})`);
  }
  await writeFile(p, String(process.pid), { mode: 0o600 });
  return async () => {
    if (Number(await readFile(p, "utf8").catch(() => "0")) === process.pid) await rm(p, { force: true });
  };
}

async function cmdInstallService(a: Args): Promise<number> {
  const s = await loadSettings(overrides(a.flags));
  const cli = fileURLToPath(import.meta.url);
  const spec: ServiceSpec = {
    role: s.role, node: stableNodePath(process.execPath), cli, stateDir: s.stateDir,
    explicitStateDir: path.resolve(s.stateDir) !== path.resolve(defaultStateDir()),
    home: os.homedir(), name: str(a.flags, "name"),
  };
  const f = serviceFile(spec);
  if (existsSync(f.path) && a.flags.force !== true) {
    console.error(`${f.path} already exists; pass --force to overwrite it`);
    return 1;
  }
  await mkdir(path.dirname(f.path), { recursive: true });
  await writeFile(f.path, f.content, { mode: 0o644 });
  console.log(`wrote ${f.path}`);
  console.log("nothing was started. To enable and start it:");
  for (const c of f.commands) console.log(`  ${c}`);
  console.log("to remove it later:");
  for (const c of f.uninstall) console.log(`  ${c}`);
  return 0;
}

async function cmdOnce(a: Args): Promise<number> {
  const s = await loadSettings(overrides(a.flags));
  if (s.role !== "client") throw new ConfigError(`this state dir is configured as ${s.role}; "once" runs on the client`);
  checkHermesHome(s.hermesHome);
  const logger = fileLogger(s.logPath);
  const hub = new HubClient(s.hubUrl!, await readToken(s.tokenPath));
  try {
    const json = a.flags.json === true;
    const r = await runCycle(s, {
      dryRun: a.flags["dry-run"] === true, firstSync: a.flags["first-sync"] === true, listIdentical: a.flags["list-identical"] === true,
      hub, logger, print: json ? () => undefined : (l) => console.log(l),
    });
    if (json) {
      console.log(JSON.stringify(r.dryRun ? r.report : {
        changes: r.changes, counts: r.counts, conflicts: r.conflicts, info: r.info, skipped: r.skipped, baseSaved: r.baseSaved,
      }, null, 2));
      return r.firstSync && !r.dryRun && !r.baseSaved ? 1 : 0;
    }
    if (!r.dryRun) {
      const c = Object.entries(r.counts).filter(([k]) => k !== "excluded-bundled").map(([k, v]) => `${k}=${v}`).join(" ");
      console.log(`${r.changes} changes${c ? ` (${c})` : ""}${r.skipped.length ? `, ${r.skipped.length} skipped (next cycle retries)` : ""}`);
      for (const f of r.conflicts) {
        if (f.startsWith("memories/")) {
          console.log(`memory over limit: nothing written; the exact merged text is in conflicts/${f}`);
          console.log(`  prune entries there and run "hsync conflicts --apply ${conflictId(f)}", or prune in Hermes and let the next cycle merge`);
        } else console.log(`conflict: loser saved as conflicts/${f} (id ${conflictId(f)})`);
      }
      if (r.info.length) console.log(`${r.info.length} first-sync item(s) parked for review (no alert): hsync conflicts`);
      if (r.firstSync && !r.baseSaved) {
        console.log("first sync incomplete; review with --dry-run and run --first-sync again");
        return 1;
      }
    }
    return 0;
  } catch (e) {
    if (e instanceof FirstSyncRequired || e instanceof CycleBusy) {
      console.error(`hsync: ${e.message}`);
      return 1;
    }
    if (e instanceof HubUnreachableError || e instanceof HubError) {
      await reportStatus(s, null, { lastError: e.message });
      await logger.warn("cycle-failed", { error: e.message });
      console.error(`hsync: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

async function cmdConflicts(a: Args): Promise<number> {
  const s = await loadSettings(overrides(a.flags));
  const ack = str(a.flags, "ack");
  const apply = str(a.flags, "apply");
  if (apply) {
    if (s.role !== "client") throw new ConfigError("--apply runs on the client");
    try {
      console.log(await applyCandidate(s, new HubClient(s.hubUrl!, await readToken(s.tokenPath)), apply, fileLogger(s.logPath)));
    } catch (e) {
      if (e instanceof ApplyError || e instanceof HubUnreachableError || e instanceof HubError) {
        console.error(`hsync: ${e.message}`);
        return 1;
      }
      throw e;
    }
    await reportStatus(s, new HubClient(s.hubUrl!, await readToken(s.tokenPath)), {});
    return 0;
  }
  const ledger = await Ledger.load(s.stateDir, s.conflictsDir);
  if (ack) {
    let n: number;
    try {
      n = ledger.ack(ack);
    } catch (e) {
      console.error(`hsync: ${(e as Error).message}`);
      return 1;
    }
    await ledger.save();
    console.log(`acknowledged ${n} item(s); the files stay in ${s.conflictsDir}`);
    if (s.role === "client") await reportStatus(s, new HubClient(s.hubUrl!, await readToken(s.tokenPath)), {});
    else await new HubState(s).refreshNeedsAttention();
    return 0;
  }
  const all = ledger.list();
  if (a.flags.json === true) {
    console.log(JSON.stringify(all.map((e) => ({ ...e, open: ledger.isOpen(e) })), null, 2));
    return 0;
  }
  if (all.length === 0) console.log("no conflicts");
  for (const e of all) console.log(describeEntry(ledger, e));
  const c = ledger.counts();
  console.log(`open: conflicts=${c.conflicts} overLimit=${c.overLimit}  info=${c.info}`);
  return 0;
}

async function cmdRestore(a: Args): Promise<number> {
  const s = await loadSettings(overrides(a.flags));
  if (a.flags.list === true) {
    const snaps = await listSnapshots(s.historyDir, a.rest[0]);
    if (snaps.length === 0) console.log(`no snapshots${a.rest[0] ? ` for ${a.rest[0]}` : ""} in ${s.historyDir}`);
    for (const x of snaps) console.log(`${new Date(x.ts * 1000).toISOString()}  ${String(x.size).padStart(7)} B  ${x.file}`);
    return 0;
  }
  const file = a.rest[0];
  if (!file) throw new UsageError("restore needs a history file (see: hsync restore --list [path])");
  // On the client, don't race a sync cycle.
  const release = s.role === "client" ? await acquireCycleLock(s.stateDir) : async () => undefined;
  try {
    console.log(await restoreSnapshot(s, file, fileLogger(s.logPath), { dryRun: a.flags["dry-run"] === true }));
    if (a.flags["dry-run"] !== true) console.log("the next sync cycle propagates it to the other machine");
    return 0;
  } catch (e) {
    if (e instanceof RestoreError) {
      console.error(`hsync: ${e.message}`);
      return 1;
    }
    throw e;
  } finally {
    await release();
  }
}

async function cmdStatus(a: Args): Promise<number> {
  const s = await loadSettings(overrides(a.flags));
  if (s.role === "client") {
    const st = await reportStatus(s, null, {});
    if (a.flags.json === true) {
      console.log(JSON.stringify(st, null, 2)); // stable fields; see SPEC §13.3
      return 0;
    }
    const pid = Number(await readFile(path.join(s.stateDir, "client.pid"), "utf8").catch(() => "0"));
    let daemon = "not running";
    if (pid > 0) {
      try {
        process.kill(pid, 0);
        daemon = `running (pid ${pid})`;
      } catch {
        daemon = "not running (stale pid file)";
      }
    }
    const base = await loadBase(s.baseDir);
    const ledger = await Ledger.load(s.stateDir, s.conflictsDir);
    console.log(`client ${st.host} -> ${s.hubUrl}`);
    console.log(`  daemon:       ${daemon}`);
    console.log(`  hub:          ${st.hubReachable === false ? "UNREACHABLE" : st.hubReachable ? "reachable" : "unknown"}`);
    console.log(`  last sync:    ${st.lastSync ?? "never"}${st.lastCycleAt ? `  (last cycle ${st.lastCycleAt})` : ""}`);
    console.log(`  last error:   ${st.lastError ?? "none"}`);
    console.log(`  base:         ${base ? `${Object.keys(base.skills).length} skill files in ${base.scopeDirs.length} synced skill dirs` : "none (first sync not done)"}`);
    console.log(`  conflicts:    ${st.conflicts} open, overLimit: ${st.overLimit} open, ${ledger.counts().info} info${st.conflicts || st.overLimit ? "  -> hsync conflicts" : ""}`);
    for (const e of ledger.list().filter((x) => ledger.isOpen(x))) console.log(`    ${describeEntry(ledger, e)}`);
    return 0;
  }
  const u = await new HubState(s).union();
  if (a.flags.json === true) {
    console.log(JSON.stringify(u, null, 2));
    return 0;
  }
  console.log(`conflicts: ${u.conflicts}  overLimit: ${u.overLimit}  lastSync: ${u.lastSync ?? "never"}  lastError: ${u.lastError ?? "none"}`);
  for (const h of Object.values(u.hosts)) {
    console.log(`  ${h.role.padEnd(6)} ${h.host}: conflicts=${h.conflicts} overLimit=${h.overLimit} lastSync=${h.lastSync ?? "-"} lastError=${h.lastError ?? "-"} seen=${h.seenAt ?? "-"}`);
  }
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  let a: Args;
  try {
    a = parseArgs(argv);
  } catch (e) {
    console.error((e as Error).message + "\n" + USAGE);
    return 2;
  }
  try {
    switch (a.cmd) {
      case "init":
        return await cmdInit(a);
      case "serve":
        return await cmdServe(a);
      case "status":
        return await cmdStatus(a);
      case "once":
        return await cmdOnce(a);
      case "conflicts":
        return await cmdConflicts(a);
      case "client":
        return await cmdClient(a);
      case "install-service":
        return await cmdInstallService(a);
      case "restore":
        return await cmdRestore(a);
      case undefined:
      case "help":
        console.log(USAGE);
        return a.cmd ? 0 : 2;
      default:
        console.error(`unknown command "${a.cmd}"\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(e.message + "\n" + USAGE);
      return 2;
    }
    if (e instanceof ConfigError || e instanceof BindError) {
      console.error(`hsync: ${e.message}`);
      return 1;
    }
    if ((e as NodeJS.ErrnoException).code === "EADDRINUSE" || (e as NodeJS.ErrnoException).code === "EADDRNOTAVAIL") {
      console.error(`hsync: cannot listen: ${(e as Error).message}`);
      return 1;
    }
    throw e;
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invoked && (invoked.endsWith(path.join("dist", "src", "cli.js")) || path.basename(invoked) === "hsync")) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
