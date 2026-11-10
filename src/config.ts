// ~/.hermes-sync/config.json and resolved runtime settings (SPEC §8). Every path the tool touches
// is derived from `hermesHome` and `stateDir` here, so --hermes-home/--state-dir apply everywhere.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const SCHEMA_VERSION = 1;
export const DEFAULT_PORT = 47821;

export type Role = "hub" | "client";

export type ConfigFile = {
  schemaVersion: number;
  role: Role;
  /** Hermes home to sync (default ~/.hermes). */
  hermesHome: string;
  /** Client: hub base URL, e.g. http://pelle.tailnet.ts.net:47821 */
  hubUrl?: string;
  /** Hub: tailnet address to bind; default auto-detected Tailscale IPv4. Never a wildcard. */
  bind?: string;
  port?: number;
  /** Hub: tailnet login (UserProfile.LoginName) whose machines may connect. */
  allowedTailnetLogin?: string;
  /** Hub: optional node-name allowlist on top of the login check. */
  allowedNodes?: string[];
  /** Hub: path to the tailscale CLI (default "tailscale" on PATH). */
  tailscaleBin?: string;
  /** Path to python3 for the memory lock helper (default "python3" on PATH). */
  python?: string;
  /** hermes-agent/skills, the origin of seeded bundled files (default <hermesHome>/hermes-agent/skills). */
  bundledSkillsDir?: string;
  /** Name this machine reports in status (default os.hostname()). */
  host?: string;
};

export type Overrides = { stateDir?: string; hermesHome?: string; bundledSkillsDir?: string };

export type Settings = ConfigFile & {
  stateDir: string;
  bundledSkillsDir: string;
  host: string;
  port: number;
  tokenPath: string;
  historyDir: string;
  conflictsDir: string;
  baseDir: string;
  logPath: string;
  needsAttentionPath: string;
};

export class ConfigError extends Error {}

export function defaultStateDir(): string {
  return path.join(os.homedir(), ".hermes-sync");
}

export function configPath(stateDir: string): string {
  return path.join(stateDir, "config.json");
}

function expandHome(p: string): string {
  return p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

export function resolveSettings(cfg: ConfigFile, stateDir: string, o: Overrides = {}): Settings {
  const hermesHome = path.resolve(expandHome(o.hermesHome ?? cfg.hermesHome));
  return {
    ...cfg,
    hermesHome,
    stateDir,
    bundledSkillsDir: path.resolve(expandHome(o.bundledSkillsDir ?? cfg.bundledSkillsDir ?? path.join(hermesHome, "hermes-agent", "skills"))),
    host: cfg.host ?? os.hostname().replace(/\.local$/, ""),
    port: cfg.port ?? DEFAULT_PORT,
    tokenPath: path.join(stateDir, "token"),
    historyDir: path.join(stateDir, "history"),
    conflictsDir: path.join(stateDir, "conflicts"),
    baseDir: path.join(stateDir, "base"),
    logPath: path.join(stateDir, "sync.log"),
    needsAttentionPath: path.join(stateDir, "NEEDS_ATTENTION"),
  };
}

export async function loadSettings(o: Overrides = {}): Promise<Settings> {
  const stateDir = path.resolve(expandHome(o.stateDir ?? defaultStateDir()));
  let raw: string;
  try {
    raw = await readFile(configPath(stateDir), "utf8");
  } catch {
    throw new ConfigError(`no config at ${configPath(stateDir)}; run "hsync init" first`);
  }
  let cfg: ConfigFile;
  try {
    cfg = JSON.parse(raw) as ConfigFile;
  } catch {
    throw new ConfigError(`${configPath(stateDir)} is not valid JSON`);
  }
  if (cfg.schemaVersion !== SCHEMA_VERSION) {
    throw new ConfigError(
      `${configPath(stateDir)} has schemaVersion ${String(cfg.schemaVersion)}, this hsync expects ${SCHEMA_VERSION}. ` +
        `No migration exists for that version; re-run "hsync init" or install a matching hsync.`,
    );
  }
  if (cfg.role !== "hub" && cfg.role !== "client") throw new ConfigError(`config role must be "hub" or "client"`);
  if (typeof cfg.hermesHome !== "string") throw new ConfigError("config is missing hermesHome");
  return resolveSettings(cfg, stateDir, o);
}

export async function writeConfig(stateDir: string, cfg: ConfigFile): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(configPath(stateDir), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
}
