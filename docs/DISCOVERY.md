# Milestone 1: discovery report

Date: 2026-11-10. Read-only on pelle. No memory or skill contents are reproduced here, only structure, sizes and hashes.

## 0. Environment

| | pelle | Mac |
|---|---|---|
| Hermes commit | `2bd378ed1b` (2026-11-05) | `2bd378ed1b` (same) |
| node | v20.19.2 | v26.13.0 (target Node 20 APIs only) |
| python3 | 3.13.5 | **3.9.6** (system; helper must stay 3.9-compatible) |
| `flock` CLI | `/usr/bin/flock` | none (irrelevant: we use the python helper) |
| `tailscale` CLI | 1.104.5 on PATH | not on PATH (App Store build at `/Applications/Tailscale.app/Contents/MacOS/Tailscale`). Only the hub needs `whois`, so this is fine. |
| `~/.hermes/memories/` | `MEMORY.md` 2164 B, `USER.md` 1314 B, both 0600, plus `.lock` files and two `USER.md.bak.*` | **empty** (no files, no `.lock` files) |
| `~/.hermes/skills/` | 422 files, 4.9 MB | 305 files |
| memory limits in config.yaml | 2200 / 1375 | 2200 / 1375 |

The repo's `SPEC.md` was byte-identical to the local `hermes-sync-spec.md`, so neither copy held the resolutions. They are now applied to `SPEC.md`.

## 1. Memory file format

Source: `hermes-agent/tools/memory_tool_store.py`.

- `ENTRY_DELIMITER = "\n§\n"`. Parsing: `raw.split(ENTRY_DELIMITER)`, then `strip()` each part and drop the empty ones. Splitting on the full delimiter means a `§` inside an entry survives.
- Read: `path.read_text(encoding="utf-8-sig")`, so a leading BOM is stripped.
- Load and mutate both **deduplicate** in order (`dict.fromkeys`, first occurrence wins).
- Write: `ENTRY_DELIMITER.join(entries)` via `utils.atomic_write_text` (mkstemp in the same dir, fsync, `os.replace`, prefix `.mem_`). **No trailing newline**, no BOM.
- Mode: Hermes passes no mode, so an existing file keeps mkstemp's 0600 and a new file gets the process umask.
- Both pelle files are in this canonical form: `"\n§\n".join(dedup(parse(raw))) == raw` holds byte for byte. No BOM, no CR, no duplicates. MEMORY.md has 5 entries, USER.md has 2. Entries span multiple lines and contain blank lines.
- **Limits count Python `len()`, which is Unicode code points, not bytes or UTF-16 units.** MEMORY.md is 2164 bytes but 2152 chars, against a limit of 2200 (98%). USER.md is 1310/1375 (95%). Both are near the limit, so the over-limit path in section 5.3 will run in real use.
- Limit check: `len(ENTRY_DELIMITER.join(entries)) > limit`.
- Drift guard: if any single entry is longer than the whole-file limit, Hermes refuses writes that add text and writes `<name>.md.bak.<ts>` snapshots. The two `USER.md.bak.*` files on pelle (1589 and 1595 B, both above today's 1375 limit) are from this guard. They are already excluded by `*.bak.*`.

## 2. Locking

- `MemoryStore._file_lock(path)`: `os.open(<name>.md.lock, O_RDWR|O_CREAT|O_NOFOLLOW, 0o600)`, then `fchmod 0600`, then `fcntl.flock(fd, LOCK_EX)`. The lock is held across a re-read from disk, the mutation and the atomic replace (`_mutate`).
- Lock files exist on pelle (`MEMORY.md.lock`, `USER.md.lock`, 0 bytes, 0600). On the Mac, Hermes creates them on the first memory write.
- `flock(2)` locks are per open file description on both Linux and macOS, so a python helper calling `fcntl.flock` interoperates with Hermes on both. The interop test is planned for milestone 2.

## 3. Where the limits come from

- `config.yaml` → `memory.memory_char_limit` and `memory.user_char_limit` (defaults in `hermes_cli/config_defaults.py:1304-1305`; read in `agent/agent_init.py:1247` and `tools/memory_tool.py:56`). The key is `user_char_limit`. Both machines set 2200 and 1375 explicitly.
- `memory.memory_enabled` and `memory.user_profile_enabled` exist too. They only gate Hermes's own writes, so sync ignores them.

## 4. Skills tree

- Hermes skips these dirs when scanning (`agent/skill_utils.py:EXCLUDED_SKILL_DIRS`): `.git .github .hub .archive .curator_backups .locks .hermes-dist .venv venv node_modules site-packages __pycache__ .tox .nox .pytest_cache .mypy_cache .ruff_cache`.
- pelle has `skills/.locks/` (per-skill and curator-run lock files) and `skills/.usage.json.lock`. Neither is in the spec's skills exclusion list (`*.lock` covers the files but not the intent).
- No symlinks and no files over 1 MB on pelle. 7 files are executable (mode 775). The rest are 664, 644 and 600.
- Hermes writes skills with `atomic_write_text(..., preserve_mode=True, create_mode=0o644)`. Modes are mixed and meaningful (scripts), so the exec bit must travel with the file.
- Mac vs pelle, excluding `.hub/`: 289 identical, 15 differ, 115 only on pelle, 1 only on the Mac. Apart from `.bundled_manifest` and `.curator_state` (both excluded), the differing files are bundled skills (`hermes-agent/*`, `claude-code`, `github`, `google-workspace`, `blocked-page-recovery`, `media/DESCRIPTION.md`). Both machines run the same Hermes commit, so these are local edits on one side, not version skew.
- Bundled-skill updater (`tools/skills_sync.py`): it records an origin hash per skill in `.bundled_manifest` (per install, not synced). On a Hermes update it overwrites a skill only if the user copy still matches the origin hash. Otherwise the skill is marked `user_modified` and skipped.

## 5. Tailscale

- `tailscale status --json` on pelle works. The login domain is gmail.com and there are 7 peers, so the tailnet holds more than your two machines, and the `allowedTailnetLogin` check is needed.
- `tailscale whois --json 127.0.0.1` exits 1 (not a tailnet address). This confirms the fail-closed path is reachable.

## 6. Spec changes this discovery calls for (proposed, not yet applied)

1. **§5.5 "trailing newline" is wrong.** Hermes writes no trailing newline. Serializer = `"\n§\n".join(dedup(strip(entries)))`, UTF-8, no BOM; parse with BOM-strip. Round-trip is guaranteed only for canonical files. A hand-edited, non-canonical file gets normalized when we write it, which is what Hermes itself does. Instead of "fix the serializer until it passes", assert canonical round-trip, and when an input is non-canonical, log it and don't write unless a merge actually changes entries.
2. **§5.3 char counting:** count code points (`[...s].length` in JS), never `.length` or bytes.
3. **§5.2 output order:** Hermes keeps insertion order. For a deterministic, minimal diff: keep the local surviving entries in local order, then append remote additions in remote order, then dedup. This keeps the idempotency check (§7.2) stable.
4. **§5.2 drift guard:** if any merged entry is longer than the whole-file limit, treat it like over-limit (do not write; candidate goes to `conflicts/`). Otherwise Hermes would refuse further writes on that machine.
5. **§5.3 limits from both sides:** a merge must fit the smaller of the two machines' limits. Proposal: the hub includes its limits in `GET /manifest`, and the client uses `min(local, hub)`.
6. **§5.4 helper protocol:** a single lock session must cover read, merge and rename, or a Hermes write between our read and our rename is lost (Hermes issue #119668 describes exactly this). Proposal: the helper is spawned per file. It takes the lock, prints the current bytes and their sha256, waits on stdin for `commit <tmpfile> <expected-sha>` or `abort`, re-checks the sha, renames, then exits and releases the lock. It has a hard timeout (e.g. 10 s) so a hung client never blocks Hermes.
7. **§3.2 skills exclusions:** exclude any path segment that starts with `.` (covers `.locks`, `.hub`, `.archive`, `.curator_backups`, `.hermes-dist`, `.usage.json*`, `.curator_*`, `.bundled_manifest`), plus `venv node_modules site-packages __pycache__` and `*.pyc`. This mirrors Hermes's own `EXCLUDED_SKILL_DIRS`.
8. **§4.2 manifest carries `mode`** (at least the exec bit). New files are created with it. Existing files keep their local mode unless the remote mode changed relative to base.
9. **First sync (no base):** the Mac has no memory files and 1 of its skill files is new, while 15 differ. With an empty base, every file differing on both sides counts as a conflict. Proposal: on first sync, a file on only one side is copied, identical files are adopted into the base, and differing files go through the normal conflict path (newer mtime live, loser to `conflicts/`). `hsync once --dry-run` must be run first to show you those 15.
10. **Bundled skills (no change, noted):** when hsync propagates a bundled skill edit, the receiving machine's `.bundled_manifest` origin hash no longer matches, so Hermes treats that skill as user-modified and stops auto-updating it there. That is the correct outcome for genuinely customized skills. For pristine bundled skills updated by Hermes on one machine first, the other machine gets the update via hsync anyway.

## 7. Bundled skills (follow-up, item 10)

Source: `hermes-agent/tools/skills_sync.py`, `tools/skill_usage.py`, `tools/skills_sync_optional.py`.

**How the manifest records them.**
- `skills/.bundled_manifest` has one `name:origin_hash` line per skill, sorted (v2 format; a v1 line is a bare name with an empty hash).
- `name` is the SKILL.md frontmatter `name:` from the first 4000 chars, falling back to the directory name. It is **keyed by name, not path**, so mapping to a directory means scanning every `SKILL.md`.
- `origin_hash` is `dir_hash(skill_dir)`: MD5 over `sorted(rglob("*"))` files, feeding `str(relpath).encode()` then the file bytes for each. Runtime caches (`__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, and a `.pyc`/`.pyo` next to its `.py`) are skipped. A legacy variant includes caches, and either variant matching counts as pristine.
- On `hermes update`, a skill is overwritten only if the user copy still matches `origin_hash`. Otherwise it is marked `user_modified` and **skipped forever**, so a locally modified bundled skill stays frozen at the version it was edited from.
- Official optional skills installed through the hub (`skills/.hub/lock.json`, `source: official`) are **also** recorded in `.bundled_manifest`. That is why pelle has 59 entries (the Mac has 44). So the manifest is the single provenance record for "came from Hermes".
- Category `DESCRIPTION.md` files are seeded once (copied only if absent) and are not in the manifest. They are pristine when byte-equal to `hermes-agent/skills/<same path>`.

**Classification today** (a read-only script that reimplements `dir_hash` and `read_skill_name`, run on both machines):

| | Mac | pelle |
|---|---|---|
| bundled, pristine (hash matches manifest) | 44 skills / 293 files | 54 skills / 298 files |
| bundled, locally modified | 0 | 5 skills / 51 files: `claude-code`, `hermes-agent`, `google-workspace`, `github`, `blocked-page-recovery` |
| user-created (not in manifest) | 0 | 9 skills / 34 files |
| loose `DESCRIPTION.md` | 10 pristine | 9 pristine, 1 modified (`media/DESCRIPTION.md`) |
| excluded (dot paths) | 2 | 29 |

This explains the earlier numbers. All 13 differing non-dot files are pelle's 5 modified bundled skills plus `media/DESCRIPTION.md`. The Mac has the current pristine versions, and pelle's are frozen edits of older ones. Of the 115 pelle-only files, about 80 are bundled or official-optional skills the Mac never installed, and 36 are user or modified-bundled content.

**Proposal.**
1. Scope is decided per skill directory. A directory is synced if it is **not pristine on at least one side**, or if it is **already in the base**. Pristine bundled skills stay per-device and are left to each machine's `hermes update`.
2. The base membership is sticky: a skill that is synced once stays synced, even if it later matches a manifest again (e.g. a revert to pristine). Without that, a revert would look like a delete.
3. Loose files outside any skill dir (category `DESCRIPTION.md`) are synced only if they differ from the bundled source on at least one side.
4. The hub runs the same classification for its side and publishes `bundledPristine: [skill dirs]` in `GET /manifest`. Files in hub-pristine dirs are omitted from the file list unless the dir is in scope.
5. Consequence, accepted: an official optional skill installed on one machine does not appear on the other. You install it there with Hermes. A synced modified bundled skill is seen by the receiving Hermes as user-modified (its origin hash differs), so Hermes stops updating it there too, which is the correct outcome.
6. The classifier reimplements Hermes's `dir_hash` and `read_skill_name` in TypeScript and is tested against the Python implementation on fixtures.

## 8. First sync (item 11)

### Actual run, 2026-11-10

Run with `hsync once --dry-run` (milestone 4 build) from a scratch copy of the Mac's `~/.hermes/skills`, against the scratch hub on pelle (`~/hsync-scratch`, hub at `e76c29b`) over the tailnet:

| category | files |
|---|---|
| copy-down | 36 |
| copy-up | 0 |
| identical | 37 |
| hub-wins | 14 |
| excluded-bundled | 307 |
| excluded-dot | Mac 2, hub n/a (the `e76c29b` hub predates the `excludedCount` field; predicted 29) |

This matches the prediction below exactly, including the dir-level hub-wins of `hermes-agent/references/projects-and-folders.md`.

`hsync once --first-sync` then applied it:
- 50 changes, with the 14 Mac versions parked in `conflicts/skills/` and none in `skills/`.
- The next cycle logged `0 changes`.
- The hub received the Mac's status (14 conflicts) and wrote `NEEDS_ATTENTION`.

### Prediction (written before the dry-run existed)

This is a simulation from the classifier and hashes above, using the rules in SPEC §6.5. It will be replaced by the real `hsync once --dry-run --first-sync` output when that command exists (milestone 7).

| category | files |
|---|---|
| copy-down (pelle → Mac) | 36 (9 user skills, plus 2 files pelle added to `hermes-agent`) |
| copy-up (Mac → pelle) | 0 (see note) |
| identical (adopted into base) | 37 |
| hub-wins (Mac version to `conflicts/`) | 14 |
| excluded-bundled (pristine on every side that has it) | 307 |
| excluded-dot | 29 |
| memory | MEMORY.md and USER.md copy-down (Mac has none) |

Note: one Mac-only file, `autonomous-ai-agents/hermes-agent/references/projects-and-folders.md`, sits inside a skill dir that is in scope because pelle modified it. File by file it would be a copy-up. On first sync, hub-wins is applied **per in-scope skill directory**: the hub's copy of the directory is authoritative, and Mac-only files inside it go to `conflicts/` instead of being pushed. That puts it in hub-wins (13 + 1 = 14).
