// Service definitions for `hsync install-service` (SPEC §2.4). Pure text generators plus the paths
// they go to. Nothing here starts, enables or loads anything.
//
// Logging: hsync writes its own log (sync.log, rotated at 5 MB) and runs with --service so it does
// not echo to stdout/stderr. stdout goes nowhere; stderr goes to <state>/service.err, which only
// ever receives output from a crash before the logger is up. Nothing goes to journald.
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A node path that survives upgrades: a stable symlink (Homebrew's /opt/homebrew/bin/node, etc.)
 * that resolves to the running binary, instead of a versioned Cellar path.
 */
export function stableNodePath(execPath: string, candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]): string {
  let real: string;
  try {
    real = realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const c of candidates) {
    try {
      if (c !== execPath && realpathSync(c) === real) return c;
    } catch {
      // not present
    }
  }
  return execPath;
}

export type ServiceSpec = {
  role: "hub" | "client";
  /** Absolute path of the node binary and of dist/src/cli.js. */
  node: string;
  cli: string;
  stateDir: string;
  /** Pass --state-dir explicitly (when it is not the default ~/.hermes-sync). */
  explicitStateDir: boolean;
  home: string;
  name?: string;
};

export function defaultServiceName(role: "hub" | "client", platform: NodeJS.Platform): string {
  return platform === "darwin" ? `local.hsync.${role}` : `hsync-${role}`;
}

function args(s: ServiceSpec): string[] {
  const a = [s.node, s.cli, s.role === "hub" ? "serve" : "client", "--service"];
  if (s.explicitStateDir) a.push("--state-dir", s.stateDir);
  return a;
}

/** systemd quoting for ExecStart: double-quote any argument with spaces, quotes, backslashes or %. */
function sdQuote(x: string): string {
  const esc = x.replace(/%/g, "%%");
  return /[\s"'\\]/.test(esc) ? `"${esc.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : esc;
}

export function systemdUnit(s: ServiceSpec): string {
  const what = s.role === "hub" ? "hub (hsync serve)" : "client (hsync client)";
  return `[Unit]
Description=hermes-sync ${what}
Documentation=https://github.com/clyqramilian/hermes-sync
# Ordering only: a --user unit cannot depend on the system tailscaled.service. hsync ${s.role === "hub" ? "serve" : "client"}
# itself waits for the Tailscale address (and retries binding) until tailscaled is up.
After=tailscaled.service network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${args(s).map(sdQuote).join(" ")}
WorkingDirectory=${sdQuote(s.home)}
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Restart=on-failure
RestartSec=10
# hsync logs to ${path.join(s.stateDir, "sync.log")} itself; journald is not used.
StandardOutput=null
StandardError=append:${path.join(s.stateDir, "service.err")}

[Install]
WantedBy=default.target
`;
}

function xml(x: string): string {
  return x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function launchdPlist(s: ServiceSpec, label: string): string {
  const a = args(s).map((x) => `    <string>${xml(x)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${a}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(s.home)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <!-- Restart whenever it exits unsuccessfully (crash, error); a clean stop stays stopped. -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <!-- hsync logs to ${xml(path.join(s.stateDir, "sync.log"))} itself. -->
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>${xml(path.join(s.stateDir, "service.err"))}</string>
</dict>
</plist>
`;
}

export type ServiceFile = { path: string; content: string; commands: string[]; uninstall: string[] };

export function serviceFile(s: ServiceSpec, platform: NodeJS.Platform = process.platform, uid = os.userInfo().uid): ServiceFile {
  const name = s.name ?? defaultServiceName(s.role, platform);
  if (platform === "darwin") {
    const p = path.join(s.home, "Library", "LaunchAgents", `${name}.plist`);
    return {
      path: p,
      content: launchdPlist(s, name),
      commands: [
        `launchctl bootstrap gui/${uid} ${p}`,
        `launchctl print gui/${uid}/${name} | grep -E 'state|last exit'`,
        `tail -f ${path.join(s.stateDir, "sync.log")}`,
      ],
      uninstall: [`launchctl bootout gui/${uid}/${name}`, `rm ${p}`],
    };
  }
  const unit = `${name}.service`;
  const p = path.join(s.home, ".config", "systemd", "user", unit);
  return {
    path: p,
    content: systemdUnit(s),
    commands: [
      "systemctl --user daemon-reload",
      `systemctl --user enable --now ${unit}`,
      `systemctl --user status ${unit} --no-pager`,
      `tail -f ${path.join(s.stateDir, "sync.log")}`,
    ],
    uninstall: [`systemctl --user disable --now ${unit}`, `rm ${p}`, "systemctl --user daemon-reload"],
  };
}
