# hermes-sync (`hsync`)

Syncs Hermes memory (`memories/MEMORY.md`, `memories/USER.md`) and skills between hubhost (always-on hub) and the MacBook (client) over Tailscale. No cloud, no accounts, no telemetry.

- [SPEC.md](SPEC.md): the spec.
- [docs/DISCOVERY.md](docs/DISCOVERY.md): the investigation behind it.
- [docs/DEPLOY.md](docs/DEPLOY.md): the live rollout and rollback procedure.

> **Caveat: bundled and official optional skills are per machine.** hsync only syncs skills that are user-created or locally modified. Pristine bundled skills, and official optional skills installed from the Hermes hub, are owned by each machine's `hermes update` and are never synced. **An official optional skill installed on only one machine will not appear on the other** — install it there with Hermes. (SPEC §3.4)

## Status

| Milestone | State |
|---|---|
| 1 Discovery | done (`docs/DISCOVERY.md`) |
| 2 Allowlist, path safety, memory format, bundled classifier, lock helper | done |
| 3 Hub API, token auth, Tailscale whois | done, verified on hubhost |
| 4 Client skills sync | done, verified against the scratch hub |
| 5 Memory merge, conflict ledger | done, verified against the scratch hub |
| 6 Client daemon, backoff, wake, hub bind retry, service units | done, outage test and systemd restart verified on hubhost |
| 7 Dry-run report, status, restore, full §6 decision table, deploy docs | done, against the scratch hub; **live rollout not done** (see DEPLOY.md) |

## What it syncs

| | synced | never synced |
|---|---|---|
| memory | `memories/MEMORY.md`, `memories/USER.md`, merged entry by entry | `*.lock`, `*.bak.*` |
| skills | user-created and locally modified skills (whole skill dirs) | pristine bundled and official optional skills; anything under a dot path (`.hub/`, `.locks/`, `.usage.json`, `.curator_*`, `.bundled_manifest`, …); `venv/`, `node_modules/`, `__pycache__/`, `*.pyc`; symlinks; files over 1 MB |
| everything else | — | `state.db`, `sessions/`, `cron/`, `config.yaml`, `.env`, `auth.json`, `mcp-tokens/`, `logs/`, `profiles/` |

## Threat model

**What is worth protecting:**
- **Memory and skills content.** It is personal: `USER.md`, `personal/example-context`.
- **Hermes's own secrets** (`.env`, `auth.json`, `mcp-tokens/`). These must never leave a machine.
- **The hsync bearer token.**
- **Integrity of both Hermes homes:** no lost entries, no clobbered skills.

| Threat | What stops it |
|---|---|
| Something on the LAN or the internet reaches the hub | The hub binds only to its Tailscale address (wildcards are refused). Every request is also checked against the Tailscale address ranges (100.64.0.0/10, fd7a:115c:a1e0::/48) before anything else, so a packet routed to the 100.x address from the LAN still gets 403. |
| Another device on the tailnet (the tailnet has ~7 peers, some shared) | Every request needs the bearer token **and** a `tailscale whois` identity matching `allowedTailnetLogin`, plus `allowedNodes` if set. Any `whois` failure means 403 (fail closed). Recommended: set `allowedNodes` to the two machines. |
| A stolen token | The token alone is useless off the tailnet. On the tailnet it still needs the allowed login and nodes. To rotate it: `hsync init --role hub --force` on hubhost, then re-run `init --role client`. |
| Reading Hermes secrets through the API, or path traversal | A strict allowlist (not a denylist). Paths are never normalized: `..`, absolute paths, backslashes and control characters are rejected outright. Every path component is checked so that no symlink is followed. Files over 1 MB are refused. Unit tests cover `../../.env`, `auth.json`, `skills/.hub/…` and symlinked dirs. |
| Eavesdropping | Traffic is plain HTTP inside Tailscale's WireGuard tunnel (encrypted and authenticated end to end). There is no extra TLS layer. |
| Data loss from a bug, a race or a bad merge | Each of these is covered separately: <ul><li>A history snapshot before every overwrite and delete (kept 30 days).</li><li>Every write re-checks the hash it planned against (`If-Match` on the hub, a hash re-check locally).</li><li>Memory: the base advances only when both sides hold the merged bytes, and nothing is ever truncated (over the limit, nothing is written).</li><li>The first sync runs only as a reviewed dry-run plan.</li><li>Conflict losers are parked in `conflicts/`, never deleted.</li><li>`hsync restore` puts any snapshot back.</li></ul> |
| Racing Hermes's own writes | Memory uses Hermes's own `flock` on `<file>.lock` (interop tested against Hermes's `MemoryStore` in both directions) plus atomic rename. Hermes's lock is never held across a network call, and a held lock times out after 5 s without forcing anything. Files modified less than 2 s ago are left for the next cycle. |
| Leaking content through logs or status | `sync.log` and `status --json` hold paths, hashes, counts and char budgets, never file or entry text. Tests assert this for near-duplicate lines. |

**Out of scope:**
- **A compromised Mac or hubhost user account.** It can already read `~/.hermes`. Through hsync it could also push a malicious skill or memory entry (prompt injection) to the other machine. Hermes scans memory entries when it loads them; hsync does not inspect content. The sync log, history and `restore` are the recovery path.
- **A tailnet admin adding devices under the same login.** Mitigation: `allowedNodes`.
- **GitHub.** The repo hosts source only; no sync traffic goes through it.

## Install

The procedure for the real first sync, with snapshots and rollback, is in [docs/DEPLOY.md](docs/DEPLOY.md). Follow it for the live machines. The steps below are the building blocks.

**Requirements:**
- Node 20+ (hubhost runs 20; tested on 20.20 and 26).
- python3 3.9+ with the stdlib `fcntl` module; it locks memory files the way Hermes does.
- The `tailscale` CLI on the hub. On macOS it lives at `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

### Both machines

```sh
git clone https://github.com/clyqramilian/hermes-sync.git ~/hermes-sync
cd ~/hermes-sync && npm ci && npm run build && npm test
alias hsync="node ~/hermes-sync/dist/src/cli.js"
```

### hubhost (hub)

```sh
LOGIN=$(tailscale status --json | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["User"][str(d["Self"]["UserID"])]["LoginName"])')
hsync init --role hub --allowed-login "$LOGIN" --allowed-nodes hubhost,<mac node name>
hsync install-service                     # writes ~/.config/systemd/user/hsync-hub.service, starts nothing
systemctl --user daemon-reload && systemctl --user enable --now hsync-hub.service
hsync status --json
```

### Mac (client)

```sh
ssh hubhost cat .hermes-sync/token | hsync init --role client --hub http://<hub tailscale ip>:47821
hsync once --dry-run                      # review; first sync only runs as this reviewed plan
hsync once --first-sync
hsync install-service                     # writes ~/Library/LaunchAgents/local.hsync.client.plist, starts nothing
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.hsync.client.plist
hsync status
```

## Daily use

```sh
hsync status [--json]                     # client: daemon, hub reachability, last sync, open conflicts
                                          # hub: union over all hosts (what the Hermes cron job reads)
hsync once --dry-run [--json]             # what a cycle would pull / push / delete / conflict on
hsync conflicts                           # parked files: id, OPEN/acked/resolved/info, kind, path
hsync conflicts --ack <id|all>            # stop alerting; the file stays in conflicts/
hsync conflicts --apply <id>              # apply a pruned over-limit memory candidate
hsync restore --list [path]               # history snapshots, newest first
hsync restore <history-file> [--dry-run]  # put one back on this machine; the next cycle propagates it
```

`status --json` fields are stable:
- top level: `conflicts`, `overLimit`, `lastSync`, `lastError`;
- per host (hub only): the same four, plus `lastCycleAt` and `hubReachable`, which were added in milestone 6.

`NEEDS_ATTENTION` exists on the hub while any open `conflict` or `over-limit` item exists on any host.

### How syncing behaves

- **First sync:** the hub wins wherever the two sides differ. The Mac's version goes to `conflicts/` as an info item, which never alerts. Mtimes are never used for this.
- **Skills after that:** a three-way merge per file against the base snapshot.
  - Changed on one side: copied to the other.
  - Deleted on one side and unchanged on the other: deleted there.
  - Deleted on one side and modified on the other: the modified file is kept.
  - Changed on both sides: the newer mtime wins and the loser goes to `conflicts/skills/…`.
  - The exec bit travels with the file.
- **Memory:** merged entry by entry, with the same bytes on both machines.
  - Removals on either side are applied; additions on either side are kept.
  - An entry edited on both sides keeps both versions and logs `near-duplicate`.
  - Over the Hermes char limit (the smaller of the two machines' limits): nothing is written. The exact merged text goes to `conflicts/memories/<file>-<ts>.md` and alerts. Prune in Hermes, or prune the candidate and run `--apply`.
- **The daemon (`hsync client`)** runs a cycle:
  - on startup;
  - on file changes (5 s debounce);
  - every 60 s;
  - on wake from sleep.
  
  When the hub is unreachable, retries back off 5 s, 30 s, 5 min with one log line per step, and recover within about 60 s of the hub returning.
- **The hub (`hsync serve`)** waits for the Tailscale address at boot and retries binding.

## Services and logging

- `install-service` writes a systemd user unit (hubhost) or a LaunchAgent (Mac) and prints the commands to start it. It never starts anything itself. `--name` picks another unit name or label.
- Both restart on failure.
- Both run with `--service`, so hsync writes only to `~/.hermes-sync/sync.log` (rotated at 5 MB, 3 kept). stdout is discarded. stderr goes to `~/.hermes-sync/service.err`, which only catches a crash before logging starts. Nothing goes to journald.
- The hub unit's `After=tailscaled.service` has no effect in a user unit, which cannot order itself after a system unit. The bind retry is what covers boot.

## Global flags

| flag | default | effect |
|---|---|---|
| `--state-dir <dir>` | `~/.hermes-sync` | config, token, base, history, conflicts, sync.log, hub state |
| `--hermes-home <dir>` | `config.json` `hermesHome` (`~/.hermes`) | every read, write, lock and `config.yaml` lookup follows it |
| `--bundled-skills-dir <dir>` | `<hermes-home>/hermes-agent/skills` | read-only source for "is this DESCRIPTION.md pristine" |

`serve` also takes `--bind`, `--port` (default 47821), `--tailscale-bin` and `--service`. `client` takes `--service`.

## Build and test

```sh
npm ci && npm run build && npm test
```

**Hermes-backed tests:** some tests run Hermes's own Python against a throwaway `HERMES_HOME`. They cover parity of `dir_hash`, `read_skill_name` and the memory format, and lock interop with `MemoryStore`.
- Hermes is found at `~/.hermes/tools/python-3*/bin/python3` + `~/.hermes/hermes-agent`, or via `HSYNC_HERMES_PYTHON` and `HSYNC_HERMES_AGENT`. The tests skip otherwise.
- Hermes installs its Python dependencies into `$TMPDIR/hsync-test-hermes-home` the first time.

**`test/merge-table.test.ts`** runs every L/R/B combination of SPEC §6 (64 triples, both mtime orders, plus the first-sync table) against a hand-written decision table, and asserts that every row of the table was exercised.

## API (hub)

All requests need `Authorization: Bearer <token>` and an allowed tailnet identity.

| request | result |
|---|---|
| `GET /manifest` | `{protocol, host, files: {path: {sha256, mtime, size, exec}}, tombstones, bundledPristine, bundledPristineLoose, limits, skipped, excludedCount}` |
| `GET /file?path=` | bytes; headers `X-Hsync-Sha256`, `X-Hsync-Exec`. 404 if absent |
| `PUT /file?path=` | `If-Match: <sha256>` or `absent`; optional `X-Hsync-Exec: 0/1`. 409 + `{current}` on mismatch, 428 without If-Match, 413 over 1 MB, 422 for a non-canonical or over-limit memory body, 503 + `Retry-After` when busy |
| `DELETE /file?path=` | `If-Match: <sha256>`; skills only; writes a tombstone |
| `PUT /status` | `{host, conflicts, overLimit, lastSync, lastError[, lastCycleAt, hubReachable]}`; 204 |
