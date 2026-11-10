# hermes-sync: memory + skills sync between two Hermes installs over Tailscale

## 1. Scope

1. Sync Hermes memory and skills between pelle (Raspberry Pi 5, Debian 13 arm64, always on) and Milian's MacBook (laptop, often asleep). Both run Hermes with `$HERMES_HOME` = `~/.hermes`, default profile only.
2. Internal tool. No accounts, no telemetry, no cloud, no updater. Reachable only over the tailnet.
3. Not synced, ever: `state.db`, `sessions/`, `cron/`, `config.yaml`, `.env`, `auth.json`, `mcp-tokens/`, `logs/`, `profiles/`, any `*.lock`, any `*.bak.*`.

## 2. Platform

1. TypeScript on Node 20 (pelle's system node is 20). Single package, no native deps. Runs under `node` on macOS (arm64) and Linux (arm64).
2. Repo name `hermes-sync`, binary `hsync`. Repo is private `clyqramilian/hermes-sync` (section 13).
3. One binary, two modes: `hsync serve` (hub, runs on pelle) and `hsync client` (runs on the Mac). pelle is the hub because it is always on; the Mac pushes and pulls when it is awake.
4. Packaging: systemd user unit on pelle (linger is already on), launchd LaunchAgent on the Mac. Provide both unit files and `hsync install-service`.
   - `install-service` writes the file and prints the enable/load commands; it never starts anything.
   - Both units restart on failure.
   - Both run with `--service`: hsync logs only to `sync.log`, stdout goes to null, and stderr goes to `service.err`. Nothing goes to journald.
   - Service files use a stable node path, never a versioned Homebrew Cellar path.

## 3. Synced set (allowlist, not denylist)

1. `memories/MEMORY.md` and `memories/USER.md`: entry-level merge (section 5).
2. `skills/**` (about 420 files, 4.8 MB): file-level three-way merge (section 6), restricted to the skill scope in 3.4. Excluded:
   - any path with a segment starting with `.` (covers `.hub/`, `.locks/`, `.archive/`, `.curator_backups/`, `.hermes-dist/`, `.usage.json*`, `.curator_*`, `.bundled_manifest`);
   - any segment named `venv`, `node_modules`, `site-packages` or `__pycache__`;
   - `*.pyc` and `*.pyo`.

   This mirrors Hermes's `EXCLUDED_SKILL_DIRS` (`agent/skill_utils.py`).
3. Anything not matching the allowlist is rejected by both server and client, even if requested. Reject paths containing `..`, absolute paths, symlinks, and files over 1 MB.
4. Bundled skills (see `docs/DISCOVERY.md` §7). Hermes seeds and updates bundled and official-optional skills per device. It records them in `skills/.bundled_manifest` as `name:md5` lines, where `name` is the SKILL.md frontmatter name (fallback: the dir name) and the hash is Hermes's `dir_hash`. Scope is decided per skill directory (the dir holding a `SKILL.md`):
   - Pristine on a side means: the name is in that side's manifest and `dir_hash` matches (either the clean or the legacy cache-including variant).
   - A skill dir is in scope if it is not pristine on at least one side that has it, or if it is already in the base. Base membership is sticky.
   - Pristine bundled skills outside the scope are never synced. Each machine's `hermes update` owns them.
   - A loose file outside any skill dir (category `DESCRIPTION.md`) is in scope if it differs from `hermes-agent/skills/<same path>` on at least one side, or is already in the base.
   - The TypeScript `dir_hash` and name parser must match Hermes's Python byte for byte. A test checks this against the Python implementation.

## 4. Architecture

1. Each side keeps a base snapshot in `~/.hermes-sync/base/`: the content hash of every synced file as of the last successful sync. Three-way merge decisions compare local, remote and base.
2. Hub HTTP API, bound to the Tailscale interface IP only (never 0.0.0.0):
   - `GET /manifest` returns `{path: {sha256, mtime, size, exec}}` for every allowlisted file on the hub. It also returns:
     - `tombstones`;
     - `bundledPristine` (the hub's pristine skill dirs, section 3.4) and `bundledPristineLoose` (its pristine loose files);
     - `limits: {memory, user}` from the hub's `config.yaml`.

     The hub cannot see the client's side, so the client applies the scope rule of section 3.4.
   - `GET /file?path=` returns the file bytes, with headers `X-Hsync-Sha256` and `X-Hsync-Exec`. Memory files are read under the Hermes lock.
   - `PUT /file?path=` takes the body plus header `If-Match: <sha256 the client believes is current>`, or `If-Match: absent` to create. It also takes an optional `X-Hsync-Exec: 0|1`. Responses:
     - 409 with `{current}` on mismatch;
     - 428 without `If-Match`;
     - 413 for a body over 1 MB;
     - 422 for a memory body that is not canonical or exceeds the hub's limits;
     - 503 with `Retry-After` when the file is under 2 s old or the memory lock times out.
   - `DELETE /file?path=` takes the same `If-Match` and writes a tombstone. Memory files are never deleted (400).
   - `PUT /status` takes the client's status JSON `{host, conflicts, overLimit, lastSync, lastError}`. Types: `host` matches `[A-Za-z0-9._-]{1,63}`; `conflicts` and `overLimit` are non-negative integers; `lastSync` is an ISO date or null; `lastError` is a string (max 500 chars) or null. The client posts it after every cycle. The hub stores the latest one per `host` (section 9).
3. Auth, checked in this order:
   - The source address must be a Tailscale address (100.64.0.0/10 or fd7a:115c:a1e0::/48), else 403. This is defense in depth on top of binding to the Tailscale IP.
   - The bearer token, else 401.
   - Then `whois`, else 403.

   Token: a shared bearer token read from `~/.hermes-sync/token` (mode 0600), generated by `hsync init`. In addition, the hub verifies the caller's tailnet identity: it runs `tailscale whois --json <remote-ip>` (or queries the local API socket) and compares `UserProfile.LoginName` with `allowedTailnetLogin` from `config.json`. If `allowedNodes` is set, the caller's node name must also be in that list. Any error (CLI missing, socket unavailable, non-zero exit, unparsable output, no match) fails closed.
4. The client runs a sync cycle: fetch manifest, diff against local and base, apply. A cycle runs on: startup, an fs watcher event (debounce 5 s), every 60 s, and wake from sleep. The hub never initiates; the client always does. The hub also uses fs watch only to refresh its own manifest cache.
5. Offline is normal. If the hub is unreachable, back off (5 s, 30 s, 5 min), keep local changes queued by simply re-diffing on the next cycle, and never error loudly.
   - Log one line per backoff step, then stay quiet until recovery, which logs one line.
   - Independently of the backoff, every 60 s tick and every wake sends a silent TCP probe to the hub. When it connects, the backoff resets and a cycle runs, so recovery takes at most about 60 s, even during the 5 min step.
   - Wake is detected by timer drift (a 10 s timer seeing a gap over 40 s); no native dependencies.
   - A cycle that skipped files because they were busy (modified < 2 s ago, memory lock held, or a 409/503 from the hub) is followed by another cycle 3 s later, at most 3 in a row.
   - The 2 s guard applies to memory files as well as skills.
   - In daemon mode, quiet cycles are not logged (`lastCycleAt` records them); `hsync once` still logs `0 changes`.
6. The hub retries binding every 5 s while the Tailscale address is missing, not yet assignable, or its port is still held. It logs one line when it starts waiting and one when it binds. A systemd user unit cannot order itself after the system `tailscaled.service`, so this retry is what covers boot.

## 5. Memory merge

Memory files are entries separated by a line containing only `§`. Entry order is not meaningful.

1. Parse each file into entries (trim whitespace). Key each entry by sha256 of its trimmed text.
2. Merge with the base snapshot: result = (base entries minus entries removed on either side) union (entries added on either side). An edited entry counts as remove plus add, so an edit on one side and a different edit on the other yields both versions. Mark such near-duplicates (normalized text similarity above 0.8) in the sync log for review; do not auto-resolve.
   - Output order must not depend on which machine computes the merge. Otherwise the two sides produce different bytes and ping-pong forever. Order: surviving base entries in base order, then newly added entries sorted by their sha256 (hex, ascending). Never "local first". Exact duplicates collapse to one.
   - When one side is unchanged since base (same entries, same order), the result is the other side verbatim. This rule is symmetric too.
   - A file missing on one side, while a base exists, counts as unchanged rather than as "every entry deleted"; the merge then restores it.
   - Apply order: push to the hub (`If-Match`) first, then re-take the local lock, verify the file is still what was read, snapshot it and commit. Hermes's lock is never held across a network call. The base advances only when both sides hold the merged bytes.
   - Test: merging with sides (A, B) and with sides (B, A) gives byte-identical output.
3. Hermes enforces hard character limits: `MEMORY.md` 2200, `USER.md` 1375. Read them from `config.yaml` keys `memory.memory_char_limit` and `memory.user_char_limit`, defaulting to these numbers.
   - Hermes measures `len("\n§\n".join(entries))` in Python, which counts Unicode code points (in JS: `[...s].length`, never `.length` or bytes).
   - The effective limit is `min(local, hub)`; the hub publishes its limits in the manifest.
   - A merged entry longer than the whole-file limit counts as over-limit as well (Hermes treats that as drift and refuses further writes).
   - If the merged result exceeds the limit, do not write it.
   - The candidate in `conflicts/memories/<file>-<ts>.md` is exactly the merged bytes that would have been written: canonical, no trailing newline.
   - A repeat cycle that produces the same candidate does not write a second file or re-alert.
   - To resolve, either prune entries in Hermes on either machine and let the next cycle merge, or prune the candidate and run `hsync conflicts --apply <id>`.
   - `--apply` is refused if either side changed since the candidate was made, or if the candidate is still over the limit. When it goes through, both sides get exactly the candidate and it becomes the base, so pruned entries stay gone. Keep both local files as they are, write `~/.hermes-sync/conflicts/<file>-<timestamp>.md` containing the merged candidate, and emit a notification (section 9). Never truncate.
4. Write with the same locking Hermes uses (`hermes-agent/tools/memory_tool_store.py`, `_file_lock`): `fcntl.flock(fd, LOCK_EX)` on the separate file `<name>.md.lock` (mode 0600), with the memory file itself replaced atomically. Node has no flock, and mkdir-based lockfiles do not interoperate, so a small bundled python3 helper (stdlib `fcntl` only, compatible with Python 3.9) does it. One lock session covers read, merge and rename, so a Hermes write cannot slip in between:
   - The helper opens `<name>.md.lock` (`O_RDWR|O_CREAT|O_NOFOLLOW`, 0600) and takes `LOCK_EX` with a timeout (default 5 s, polling `LOCK_EX|LOCK_NB`).
   - It prints the current file bytes and their sha256.
   - It waits on stdin for `commit <tmpfile> <expected-sha>` or `abort`.
   - On commit, it re-checks the sha, renames the staged temp file (same directory) into place, and exits, which releases the lock.
   - On lock timeout, sha mismatch, or no command within the timeout, it aborts the write. The cycle skips that file quietly and retries next cycle. Never block Hermes, never force.
   - If `python3` is missing, exit with a clear message. A test must show the helper blocks while Hermes's own `MemoryStore` holds the lock. Before overwriting, copy the old file to `~/.hermes-sync/history/<path>.<unix-ts>`.
5. Use the exact format Hermes writes:
   - Parse: decode UTF-8 and strip a leading BOM, split on `"\n§\n"`, `trim()` each part, drop empty ones, deduplicate in order (first occurrence wins).
   - Serialize: `entries.join("\n§\n")`, UTF-8, no BOM, **no trailing newline**.
   - Memory files are always written with mode 0600.
   - A canonical file (one Hermes wrote) round-trips byte-identically. Test this against the current `MEMORY.md` and `USER.md`.
   - A non-canonical file (hand-edited, blank lines around `§`) is normalized only when a merge actually changes its entry set. Otherwise it is left untouched, and the normalization is logged once.

## 6. Skills merge

1. Per file, decide by comparing local hash L, remote hash R, base hash B:
   - L == R: nothing.
   - L == B, R != B: take remote (pull).
   - R == B, L != B: push local.
   - L != B and R != B and L != R: conflict. Newer mtime wins as the live file. The loser is saved as `~/.hermes-sync/conflicts/skills/<path>.conflict-<host>-<timestamp>` and listed in the sync log. Conflict files never go into `skills/`, so Hermes never loads them.
   - Deleted on one side and unchanged on the other: delete on the other side. Deleted on one side and modified on the other: keep the modified file.
   - Correctness must not depend on tombstones. The client applies these rules from the manifest and its base alone:
     - Absent on hub, present in base, local == base: deleted remotely. Delete locally (history snapshot first).
     - Absent on hub, present in base, local != base: keep it and push it as a modification.
     - Absent locally, present in base, remote == base: deleted locally. Send `DELETE` with `If-Match: B`.
     - Absent locally, present in base, remote != base: pull the remote file.
   - Tombstones (kept 30 days) are only an optimization for the hub's manifest. Losing one must never change the result.
2. Same atomic write and history snapshot rules as section 5 (without the memory lock). Only the executable bit is synced:
   - A new file is created at 0644, or 0755 if `exec` is set.
   - An existing file keeps its local mode, except that the user exec bit (with group and other exec where read is set) is flipped when the remote `exec` differs from base.
3. New directories are created as needed; empty directories are removed after a delete.
4. Never touch a file that is currently being written: if mtime is under 2 s old, defer it to the next cycle.
5. First sync (empty base on the client). The mtime tiebreak is **not** used. Version skew on a new machine must never overwrite pelle's newer files.
   - Requires a prior `hsync once --dry-run` and then an explicit `hsync once --first-sync`. The client refuses to sync with an empty base otherwise.
   - Only on hub: copy down. Identical on both sides: adopt into the base.
   - Differing: hub wins. The Mac version is saved to `~/.hermes-sync/conflicts/` and reported.
   - Hub wins applies per in-scope skill directory: files only on the Mac inside a skill dir that exists on the hub go to `conflicts/` and are not pushed.
   - Only on the Mac, in a dir the hub does not have: copy up.
   - Memory: hub wins too. The Mac's entries not on the hub are saved to `conflicts/memories/<file>.first-sync-<host>-<ts>.md` as a `first-sync` (info) item and are not merged.
   - Memory first sync is decided per file, by whether a memory base exists. Copy-down, copy-up and identical need no flag. A hub-wins that sets local entries aside needs the dry-run plus `--first-sync`, like the skills first sync.
   - The dry-run prints counts by category: copy-down, copy-up, identical, hub-wins, excluded-bundled, excluded-dot. Record the first real run's counts in `docs/DISCOVERY.md` §8.

## 7. Behaviour that must hold

1. Running Hermes sessions load memory at session start, so a sync never needs to signal Hermes. The sync tool must not touch any Hermes process.
2. The sync is idempotent: running a cycle twice with no changes writes nothing and logs `0 changes`.
3. History cleanup: delete `~/.hermes-sync/history` entries older than 30 days on each daemon start.
4. Clock skew: do not use mtime for anything except the skills conflict tiebreak (never on first sync) and the 2 s write-in-progress guard.

## 8. Storage

1. Local state in `~/.hermes-sync/`: `token`, `config.json` (hub URL, `hermesHome`, mode, `allowedTailnetLogin`, optional `allowedNodes`), `base/`, `history/`, `conflicts/`, `sync.log` (rotate at 5 MB, keep 3).
2. `config.json` carries a `schemaVersion`. Bump it when the layout changes; migrate on start or exit with a clear message.
3. The base snapshot is authoritative for merge decisions only; the synced files themselves are authoritative for content.

## 9. Notifications

1. On any memory over-limit conflict or any skills conflict, write one line to `sync.log` and print it in `hsync status`.
   - Every parked file gets an entry in the conflict ledger `~/.hermes-sync/conflicts.json`, with a kind:
     - `conflict`: a skills conflict from a normal cycle;
     - `over-limit`: a memory candidate;
     - `first-sync`: a hub-wins loser of the first sync.
   - Alerts (the `conflicts` and `overLimit` counts in status, and `NEEDS_ATTENTION`) count only `conflict` and `over-limit` entries that are not acknowledged, not resolved, and whose file still exists.
   - `first-sync` entries are info only. They are expected, are kept for review, and never alert, so a first sync does not trigger a DM.
   - `hsync conflicts --ack <id|all>` acknowledges entries. The files stay in `conflicts/`.
   - An over-limit entry resolves itself as soon as a merge of that file fits, or when it is applied or superseded by a newer candidate.
2. Clients report to the hub through `PUT /status` after every cycle. The hub's own unresolved items are the files under its `conflicts/skills/` (conflicts) and `conflicts/memories/` (overLimit). The hub writes a heartbeat (`hub.json`) every 60 s; if it is older than 5 min, status reports the hub with `lastError: "hub not running"`. The hub keeps the latest status per host and writes `~/.hermes-sync/NEEDS_ATTENTION` while any client, or the hub itself, has unresolved items (and removes it when none remain). On the hub, `hsync status --json` returns the union plus one entry per host. A client not seen for more than 24 h is reported with `lastError: "stale"`. A Hermes cron job on pelle turns that into a Chat DM; do not build a messaging integration.

## 10. CLI

1. `hsync init --role hub|client --hub <url>` creates config and token (on the client, takes the token from stdin). On the hub it prompts for `allowedTailnetLogin`.
2. Global flags for every command: `--state-dir` (default `~/.hermes-sync`), `--hermes-home` (overrides `hermesHome`; every read, write, lock and `config.yaml` lookup follows it), `--bundled-skills-dir`. `serve` also takes `--bind`, `--port`, `--tailscale-bin`.
3. `hsync serve`, `hsync client`, `hsync once` (single cycle, exit 0/1), `hsync status`, `hsync conflicts`, `hsync restore <history-file>`, `hsync install-service`.
4. `hsync conflicts [--json]` lists ledger entries (id, state, kind, path, file); `--ack <id|all>` acknowledges; `--apply <id>` applies a pruned over-limit memory candidate.
5. `hsync once --dry-run` prints what each cycle would pull, push, delete and conflict on, without writing anything. `hsync once --first-sync` performs the first sync (section 6.5).
   - The dry-run output is grouped by category, with counts, both versions' short hashes per file, and, for conflicts, which side is newer. Memory gets one line per file with its char budget.
   - It ends with a `counts:` line (including excluded-bundled and excluded-dot) and writes nothing to the Hermes home.
   - `--json` prints the same plan as structured data. `--list-identical` also lists identical files.
6. `hsync restore <history-file>` writes a history snapshot over the current file on the machine where it is run, as a local edit:
   - the current version is snapshotted first;
   - memory is written under Hermes's lock;
   - on the client it takes the cycle lock;
   - the next cycle propagates it like any other edit.

   Only snapshots inside `history/` whose original path is in the allowlist can be restored. `hsync restore --list [path]` lists snapshots, newest first. `--dry-run` writes nothing.

## 11. Milestones (each ends in a runnable check)

1. Discovery report, no code: confirm the exact memory file format and separator by reading `~/.hermes/memories/*.md`, find how Hermes locks those files (check the `.lock` files and Hermes source under `~/.hermes/hermes-agent/` on pelle), and find where the user-memory limit is configured. Report findings before milestone 2.
2. Allowlist, path safety, serializer round-trip, bundled-skill classifier, lock helper. Checks: round-trip of current `MEMORY.md` and `USER.md` is byte-identical; `../../.env` and `auth.json` are rejected; TS `dir_hash` matches Hermes's Python; the helper blocks while Hermes's `MemoryStore` holds the lock and aborts after 5 s.
3. Hub API plus auth plus Tailscale `whois`. Check: a request without the token gets 401; from a non-tailnet address the connection is refused; a PUT with a stale `If-Match` gets 409.
4. Skills sync. Check: edit a skill on the Mac, one cycle later it appears on pelle byte-identical with a history snapshot. Edit the same file on both sides: conflict file lands in `conflicts/`, the newer one is live.
5. Memory merge. Checks: merging (A, B) and (B, A) gives byte-identical output; add one entry on each side while apart; after sync both files hold both entries. Delete an entry on the Mac; it is gone on pelle. Two edits of the same entry produce both versions plus a log line. A merge that would exceed 2200 chars is not written, and `conflicts/` holds the candidate.
6. Watcher, backoff, wake handling, service units. Check: with the hub stopped, the client logs one line per backoff step, and recovers within 60 s of the hub returning, with no manual action.
7. `hsync once --dry-run`, `status`, `restore`, and a test suite for the merge functions (table-driven, including every L/R/B combination in section 6).

## 12. Non-goals and non-negotiables

1. No syncing of sessions or history. No real-time editing, no CRDTs, no database.
2. No secrets in the repo, logs or sync log. Never log file contents, only paths and hashes.
3. Never write outside the synced allowlist. Never delete a file without writing a history snapshot first.
4. Do not change Hermes itself or its config. Read `config.yaml` only.

## 13. Decisions (settled)

1. Repo: private `clyqramilian/hermes-sync` on GitHub, created already, hosts source only. Sync traffic never goes through GitHub; it moves only between the two machines over Tailscale. Push the spec as `SPEC.md` and build in this repo.
2. Default profile only. `profiles/` is never synced.
3. Conflict alerts go to Milian's Google Chat DM. The tool itself does not post. It writes `NEEDS_ATTENTION` and exposes `hsync status --json` (fields: `conflicts`, `overLimit`, `lastSync`, `lastError`); a Hermes cron job on pelle reads that and sends the DM. Build the JSON output and keep it stable. Milestone 6 adds two optional per-host fields, `lastCycleAt` (ISO date) and `hubReachable` (boolean). Existing fields are unchanged.
4. The Mac runs client mode only. Sync is two-way: changes made on either machine propagate to the other. pelle is only the always-on meeting point, not the master copy.
