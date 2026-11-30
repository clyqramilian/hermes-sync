# Live deployment: first sync of hubhost and the MacBook

This is the order for switching hsync on against the **live** `~/.hermes` on both machines. Every step says what to check before moving on. Nothing here has been run against the live homes yet. Everything up to this point was tested against scratch copies (`~/hsync-scratch` on hubhost, a scratch copy of `~/.hermes/skills` on the Mac).

Conventions:
- `hsync` means `node ~/hermes-sync/dist/src/cli.js` (`alias hsync="node ~/hermes-sync/dist/src/cli.js"`).
- `TS` is a UTC timestamp fixed once per machine for the whole rollout: `TS=$(date -u +%Y%m%dT%H%M%SZ)`. Write it down.
- `HUB_IP` is hubhost's Tailscale IPv4. On the Mac: `HUB_IP=$(/Applications/Tailscale.app/Contents/MacOS/Tailscale ip -4 hubhost)`.

## 0. Preconditions

1. **Both repos on the same release commit, built and tested:**
   ```sh
   cd ~/hermes-sync && git pull && git log --oneline -1 && npm ci && npm run build && npm test
   ```
   Expect the same commit on both machines and 0 failures.
2. **The scratch hub is gone from hubhost.** It binds the same port (47821) on the same address, so the real hub could not start while it runs:
   ```sh
   systemctl --user disable --now hsync-hub-scratch.service
   rm ~/.config/systemd/user/hsync-hub-scratch.service && systemctl --user daemon-reload
   ss -ltn | grep 47821        # expect: nothing
   ```
   Keep `~/hsync-scratch` and `~/hsync-scratch-state` until the rollout is done; they are harmless.
3. **No scratch client daemon running on the Mac:** `pgrep -fl "cli.js client"` should print nothing.
4. **Quiet Hermes on both machines** for the length of the rollout (about 15 minutes): no interactive sessions, and Hermes cron jobs paused if they write memory or skills. hsync is safe against concurrent Hermes writes, but a quiet system makes the review in step 5 match what actually gets applied (a plan that changes is refused, and you would have to re-review).
5. **Mac node name for the allowlist:** run `tailscale status` on hubhost and note the Mac's name in the second column (e.g. `my-macbook`).

## 1. Snapshot both Hermes homes (before hsync touches anything)

On **each** machine, with its own `TS`:

```sh
mkdir -p ~/hermes-snapshots
tar -C ~/.hermes -czf ~/hermes-snapshots/hermes-$TS.tgz memories skills
( cd ~/.hermes && find memories skills -type f -print0 | sort -z | xargs -0 shasum -a 256 ) > ~/hermes-snapshots/hermes-$TS.sha256
tar -tzf ~/hermes-snapshots/hermes-$TS.tgz | grep -c -v '/$'     # file count
wc -l < ~/hermes-snapshots/hermes-$TS.sha256                    # must equal the count above
```

On hubhost, `shasum` may be missing; use `sha256sum` instead. The snapshot lives outside `~/.hermes` and outside `~/.hermes-sync`, so neither Hermes nor hsync ever touches it.

Check: the two counts match. Expect about 420 files on hubhost (skills + memories + lock files) and about 305 on the Mac.

## 2. Hub on hubhost (real state dir `~/.hermes-sync`, real `~/.hermes`)

```sh
LOGIN=$(tailscale status --json | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["User"][str(d["Self"]["UserID"])]["LoginName"])')
hsync init --role hub --allowed-login "$LOGIN" --allowed-nodes hubhost,<mac node name>
hsync install-service
systemctl --user daemon-reload
systemctl --user enable --now hsync-hub.service
systemctl --user status hsync-hub.service --no-pager
tail -3 ~/.hermes-sync/sync.log
```

Check:
- `sync.log` shows `INFO serve bind=100.x.y.z port=47821 hermesHome=/home/user/.hermes stateDir=/home/user/.hermes-sync`.
- From the Mac, `curl -s -o /dev/null -w '%{http_code}\n' http://$HUB_IP:47821/manifest` prints `401` (no token).

The hub only serves; it does not change `~/.hermes` until a client writes to it.

## 3. Client config on the Mac (real `~/.hermes`)

```sh
ssh hubhost cat .hermes-sync/token | hsync init --role client --hub http://$HUB_IP:47821
hsync status
```

Check: `base: none (first sync not done)` and `hub: unknown`. Do **not** install the LaunchAgent yet. Before the first sync, the daemon would only log "first sync required", but it is cleaner to start it after step 6.

## 4. Dry run

```sh
hsync once --dry-run | tee ~/hermes-snapshots/first-sync-plan-$TS.txt
hsync once --dry-run --json > ~/hermes-snapshots/first-sync-plan-$TS.json
```

`--dry-run` writes nothing to `~/.hermes`. It records the plan's digest in `~/.hermes-sync/first-sync-plan.json`, so step 6 can refuse anything else.

## 5. Review the plan

The plan starts with `FIRST SYNC plan: hub hubhost (...)`. Compare it with the scratch run in `docs/DISCOVERY.md` §8 (copy-down 36, copy-up 0, identical 37, hub-wins 14, excluded-bundled 307). The live numbers can differ by whatever was edited since 2026-11-10. Go through this checklist:

- **copy down (hub → this machine):** hubhost's user skills (`devops/hubhost-hermes-wiring`, `personal/example-context`, `reverse-engineer-anything`, …) and the two files hubhost added to `hermes-agent`. Anything here you don't want on the Mac?
- **copy up (this machine → hub):** skills that exist only on the Mac. Expect 0, or only skills you created on the Mac.
- **hub wins:** hubhost's edited bundled skills (`claude-code`, `hermes-agent/*`, `google-workspace`, `github`, `blocked-page-recovery`, `media/DESCRIPTION.md`). The Mac's copies go to `~/.hermes-sync/conflicts/skills/` as info items. Any **user** skill in this list means the Mac has edits hubhost doesn't: stop and look at it first.
- **memory:** expect `memory memories/MEMORY.md: copy-down (write here); 2152/2200 chars` and the same for `USER.md` (1310/1375), because the Mac has no memory files.
  - `hub wins … local-only entries go to conflicts/` means the Mac has entries hubhost doesn't. They are kept in `conflicts/memories/` but not merged; decide whether that is acceptable.
  - `OVER LIMIT` means stop.
- **deferred:** should be 0. If not, something is writing; wait and re-run step 4.
- **excluded-dot(hub):** about 29.

If anything is wrong, stop here. Nothing has been written yet. To abandon: on the Mac `rm -rf ~/.hermes-sync`; on hubhost `systemctl --user disable --now hsync-hub.service` (`~/.hermes` is untouched).

## 6. First sync

```sh
hsync once --first-sync
```

This applies exactly the reviewed plan. If anything changed since step 4 it refuses: run step 4 again and re-review.

Expect `N changes (copy-down=… hub-wins=… identical=…)`, a line saying how many first-sync items were parked for review (no alert), and exit code 0. If it prints `first sync incomplete`, nothing is half-applied in a way that matters: the base was not saved. Re-run step 4 and step 6.

## 7. Verify

```sh
# Mac
hsync once                                 # expect: 0 changes
hsync once --dry-run                       # expect: skills: no changes / memory: no changes
hsync status                               # base: N skill files in M synced skill dirs; conflicts 0 open; info = hub-wins count
hsync conflicts                            # only "info" entries (first-sync)
shasum -a 256 ~/.hermes/memories/*.md
# hubhost
sha256sum ~/.hermes/memories/*.md          # must equal the Mac's
hsync status --json                        # conflicts 0, overLimit 0, the Mac listed with lastSync set
ls ~/.hermes-sync/NEEDS_ATTENTION          # expect: No such file
```

Then a round trip in each direction:
- Have Hermes on the Mac add a harmless memory entry, run `hsync once`, and check it appears in hubhost's `MEMORY.md`.
- Remove it on hubhost (Hermes), run `hsync once` on the Mac, and check it is gone.

The char budget is tight (2152/2200), so keep the test entry short.

## 8. Daemon on the Mac

```sh
hsync install-service
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.hsync.client.plist
launchctl print gui/$(id -u)/local.hsync.client | grep -E 'state|last exit'
tail -3 ~/.hermes-sync/sync.log            # INFO client hub=http://...:47821 hermesHome=/Users/user/.hermes ...
hsync status                               # daemon: running (pid …), hub: reachable
```

Unpause the Hermes cron jobs.

## 9. Alerts

Point the Hermes cron job on hubhost at `hsync status --json` (or at the existence of `~/.hermes-sync/NEEDS_ATTENTION`). DM when `conflicts > 0` or `overLimit > 0`. Optionally also DM when any host has `lastError` set: `"stale"` means the Mac hasn't checked in for 24 h, and `"hub not running"` means the hub's heartbeat stopped.

For the first day, run `hsync status` on both machines now and then, and skim `~/.hermes-sync/sync.log`.

## Rollback

### One file

Every overwrite and delete leaves a snapshot in `~/.hermes-sync/history/` on the machine where it happened (kept 30 days). To put one back:

```sh
hsync restore --list skills/<path>/SKILL.md          # or memories/MEMORY.md
hsync restore <history file from the list> --dry-run
hsync restore <history file from the list>
```

The restore is a local edit: the current version is snapshotted first, and the next cycle carries it to the other machine. Pick the machine whose history has the version you want. A version that arrived by copy-down was never overwritten on the receiving side, so only the sending side's history has it. First-sync losers are in `~/.hermes-sync/conflicts/` on the Mac.

### Everything (back to the step 1 snapshots)

1. Stop both services:
   ```sh
   launchctl bootout gui/$(id -u)/local.hsync.client      # Mac
   systemctl --user disable --now hsync-hub.service        # hubhost
   ```
2. Stop Hermes on both machines (gateway and any sessions), so nothing writes `memories/` during the restore.
3. On each machine, move the current dirs aside (don't delete them) and unpack that machine's own snapshot:
   ```sh
   cd ~/.hermes && mv memories memories.hsync-rollback-$(date -u +%Y%m%dT%H%M%SZ) && mv skills skills.hsync-rollback-$(date -u +%Y%m%dT%H%M%SZ)
   tar -C ~/.hermes -xzf ~/hermes-snapshots/hermes-$TS.tgz
   ( cd ~/.hermes && shasum -a 256 -c ~/hermes-snapshots/hermes-$TS.sha256 | grep -v ': OK$' )   # expect no output
   ```
4. Start Hermes again.
5. hsync state is now stale. Before re-enabling it, start over: `rm -rf ~/.hermes-sync` on both machines (or move it aside to keep the history), then follow this document again from step 2.

## What changes where (for the record)

| | hubhost | Mac |
|---|---|---|
| `~/.hermes/memories`, `~/.hermes/skills` | written by the hub, on behalf of the client (via `If-Match`, with history) | written by `hsync once` / `hsync client` |
| `~/.hermes-sync/` | config, token, history, `clients.json`, `tombstones.json`, `hub.json`, `NEEDS_ATTENTION`, `sync.log`, `service.err` | config, token, base, history, conflicts + `conflicts.json`, `status.json`, `sync.log`, `service.err` |
| service | `~/.config/systemd/user/hsync-hub.service` | `~/Library/LaunchAgents/local.hsync.client.plist` |
| never touched | `config.yaml` (read only), `.env`, `auth.json`, `state.db`, `sessions/`, `cron/`, `profiles/`, everything else under `~/.hermes` | same |
