# hermes-sync (`hsync`)

Syncs Hermes memory (`memories/MEMORY.md`, `memories/USER.md`) and skills between pelle (always-on hub) and the MacBook (client) over Tailscale. Internal tool: no cloud, no accounts, no telemetry. The spec is [SPEC.md](SPEC.md); the investigation behind it is [docs/DISCOVERY.md](docs/DISCOVERY.md).

> **Caveat: bundled and official optional skills are per machine.** hsync only syncs skills that are user-created or locally modified. Pristine bundled skills, and official optional skills installed from the Hermes hub, are owned by each machine's `hermes update` and are never synced. **An official optional skill installed on only one machine will not appear on the other** — install it there with Hermes. (SPEC §3.4)

## Status

| Milestone | State |
|---|---|
| 1 Discovery | done (`docs/DISCOVERY.md`) |
| 2 Allowlist, path safety, memory format, bundled classifier, lock helper | done |
| 3 Hub API, token auth, Tailscale whois | done, verified on pelle |
| 4 Client skills sync (`hsync once`, `--dry-run`, `--first-sync`) | done, verified against the scratch hub |
| 5 Memory merge, conflict ledger (`hsync conflicts --ack/--apply`) | done, verified against the scratch hub |
| 6 Client daemon (watcher, backoff, wake), hub bind retry, service units | done; outage test against the scratch hub pending |
| 7 Restore | not started |

## Requirements

- Node 20+ (pelle runs 20; tested on 20.20 and 26).
- python3 3.9+ with the stdlib `fcntl` module, for locking memory files the way Hermes does.
- The hub needs the `tailscale` CLI (for `whois`). On macOS it lives at `/Applications/Tailscale.app/Contents/MacOS/Tailscale`; pass `--tailscale-bin` or set `tailscaleBin`.

## Build and test

```sh
npm ci
npm run build
npm test
```

Some tests run Hermes's own Python against a throwaway `HERMES_HOME` (parity of `dir_hash`/`read_skill_name`/memory format, and lock interop with `MemoryStore`). They find Hermes at `~/.hermes/tools/python-3*/bin/python3` + `~/.hermes/hermes-agent`, or via `HSYNC_HERMES_PYTHON` and `HSYNC_HERMES_AGENT`, and skip otherwise. Hermes installs its Python dependencies into `$TMPDIR/hsync-test-hermes-home` the first time.

## Running the hub

```sh
node dist/src/cli.js init --role hub --allowed-login you@example.com   # prompts for the login if omitted on a TTY
node dist/src/cli.js serve
node dist/src/cli.js status --json
```

Global flags, accepted by every command:

| flag | default | effect |
|---|---|---|
| `--state-dir <dir>` | `~/.hermes-sync` | config, token, history, conflicts, sync.log, hub state |
| `--hermes-home <dir>` | `config.json` `hermesHome` (`~/.hermes`) | every read, write, lock and `config.yaml` lookup follows it |
| `--bundled-skills-dir <dir>` | `<hermes-home>/hermes-agent/skills` | read-only source for "is this DESCRIPTION.md pristine" |

`serve` also takes `--bind <tailscale ip>`, `--port <n>` (default 47821) and `--tailscale-bin <path>`. The hub binds to its Tailscale address only (auto-detected; a wildcard is refused) and checks every request in order: source address in 100.64.0.0/10 or fd7a:115c:a1e0::/48 (else 403), bearer token (else 401), `tailscale whois` login and optional node allowlist (else 403; any whois error refuses).

## Running the client

```sh
ssh pelle cat .hermes-sync/token | node dist/src/cli.js init --role client --hub http://<pelle tailscale ip>:47821
node dist/src/cli.js once --dry-run      # first time: review the first-sync plan
node dist/src/cli.js once --first-sync   # applies exactly the reviewed plan (refused if it changed)
node dist/src/cli.js once                # one cycle; exit 0 on success, 1 on error
node dist/src/cli.js status [--json]
```

The first sync never uses mtimes. Where the two sides differ, the hub wins and the Mac's version goes to `~/.hermes-sync/conflicts/skills/`. After that, each cycle does a three-way merge against the base snapshot in `~/.hermes-sync/base/skills.json`; conflicts are resolved by newer mtime, and the loser is saved under `conflicts/`, never in `skills/`. Memory files are merged entry by entry (SPEC §5):
- Entries removed on either side are removed; entries added on either side are kept.
- An entry edited on both sides keeps both versions, and the sync log gets a `near-duplicate` line.
- The result is the same bytes on both machines.
- If the merge would exceed the Hermes char limit (the smaller of the two machines' `config.yaml` limits), nothing is written. The exact merged text goes to `~/.hermes-sync/conflicts/memories/<file>-<ts>.md` and `overLimit` alerts. To resolve, either prune entries in Hermes and let the next cycle merge, or prune the candidate file and run `hsync conflicts --apply <id>`.

### Conflicts and alerts

```sh
node dist/src/cli.js conflicts             # id, state (OPEN/acked/resolved/info), kind, path, parked file
node dist/src/cli.js conflicts --ack <id>  # or --ack all: stop alerting, keep the file
node dist/src/cli.js conflicts --apply <id>
```

Only open `conflict` and `over-limit` items count toward `NEEDS_ATTENTION`. First-sync hub-wins items are recorded as info and never alert.

## Running as services

`hsync install-service` writes the unit for this machine's role, prints the commands to enable it, and **starts nothing**:
- pelle, hub: a systemd user unit, `~/.config/systemd/user/hsync-hub.service` (linger is on);
- Mac, client: a LaunchAgent, `~/Library/LaunchAgents/local.hsync.client.plist`.

Both units:
- restart on failure (systemd `Restart=on-failure`; launchd `KeepAlive.SuccessfulExit=false`);
- run with `--service`, so hsync writes only to `~/.hermes-sync/sync.log`;
- send stdout nowhere and stderr to `~/.hermes-sync/service.err`, which only ever catches a crash before logging starts. Nothing goes to journald.

`--name` picks another unit name or label, e.g. for a scratch instance.

**Waiting for Tailscale:** the hub unit has `After=tailscaled.service`, but a systemd user unit cannot order itself after a system unit. What actually covers boot is `hsync serve`: it retries binding every 5 s until the Tailscale address exists, logging one line when it starts waiting and one when it binds.

**The client daemon (`hsync client`)** runs a cycle:
- on startup;
- on changes under `memories/` and `skills/` (5 s debounce);
- every 60 s;
- on wake from sleep, detected by timer drift.

**When the hub is unreachable:** retries back off 5 s, 30 s, 5 min, with one log line per step and then nothing more. Every 60 s tick and every wake also sends a silent TCP probe, and a cycle runs as soon as the hub answers, so recovery takes at most about 60 s.

**Files being written:** files modified less than 2 s ago, and memory files whose Hermes lock is held, are left for a follow-up cycle 3 s later.

**Logging:** quiet cycles are not logged. `lastCycleAt` in `status --json` shows the daemon is alive.

## API (hub)

All requests need `Authorization: Bearer <token>`.

| request | result |
|---|---|
| `GET /manifest` | `{protocol, host, files: {path: {sha256, mtime, size, exec}}, tombstones, bundledPristine, bundledPristineLoose, limits, skipped}` |
| `GET /file?path=` | bytes; headers `X-Hsync-Sha256`, `X-Hsync-Exec`. 404 if absent |
| `PUT /file?path=` | body = new content; `If-Match: <sha256>` or `If-Match: absent` to create; optional `X-Hsync-Exec: 0/1`. 409 + `{current}` on mismatch, 428 without If-Match, 413 over 1 MB, 422 for a non-canonical or over-limit memory body, 503 + `Retry-After` when the file is busy or Hermes holds the memory lock |
| `DELETE /file?path=` | `If-Match: <sha256>`; skills only (memory files are never deleted); writes a tombstone |
| `PUT /status` | `{host, conflicts, overLimit, lastSync, lastError}` from a client; 204 |

Paths outside the allowlist (secrets, config, sessions, dot paths under `skills/`, `..`, absolute paths) get 400 before anything touches the disk. Symlinks anywhere on the path and files over 1 MB get 403.
