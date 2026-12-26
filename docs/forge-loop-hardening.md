# Forge Loop — Hardening Review

Review of the loop feature (`cli/src/loop/*`, `cli/src/commands/loop.ts`) against its stated
guarantees in `docs/forge-loop.md`. Findings are ordered by severity. Each entry lists the
evidence, the failure mode, the fix, and its status.

**Status:** every finding is addressed in the accompanying change unless marked *Accepted*.
The regression tests are in `cli/src/__tests__/loop-hardening.test.ts`; the full suite passes
typecheck, lint and tests.

## What is already solid

Worth keeping, and worth not regressing:

- Strict isolation fails closed: no bubblewrap → error, no host fallback; `--clearenv`,
  `--cap-drop ALL`, read-only `.git`, no Docker socket, only the selected provider's API key
  is copied (`isolation.ts`).
- Mission checkpoints verify parent, tree, subject and committer, and commit with an explicit
  identity, hooks disabled and signing off (`mission.ts:62-76`).
- Review is cross-provider by default; same-provider runs are explicitly labelled
  `verified-pilot` / `pr-verified-pilot` rather than `verified-local`.
- Cost accounting is conservative: reservations are never reduced (`MAX`), unknown costs are
  surfaced as `unknownCalls`, and missing usage is never invented.
- Delivery validates branch, origin URL, PR head SHA and CI head SHA before accepting a PR.
- `parseReview` / `parsePlan` are strict, bounded and reject ambiguous output instead of guessing.

---

## High

### H1. `isolation: "strict"` was silently ignored outside missions

`core.ts:148` gated sandboxing on `g.mission && g.config.isolation !== "pilot"`. Legacy
objectives (`loop run`, `/goal`) and every answer (`/ask`) never set `g.mission`, so they took
the unsandboxed branch. Trusted checks at `core.ts:229` ran `runner(cmd, …)` directly.

**Impact:** a policy that said `strict` ran the model and the checks with the supervisor's
full environment, filesystem and credentials. `loop doctor --strict` still passed, which made
the gap worse.

**Fix:** `isolationMode()` selects the mode: an explicit `strict` policy is honoured for every
goal type, missions still default to strict, and legacy/answer goals default to pilot. The
answer workspace is git-initialised so strict isolation can bind it.

**Status:** fixed.

### H2. Legacy delivery committed through repo-controlled Git hooks

`delivery.ts:49` ran `git commit -m …` with no `-c core.hooksPath=/dev/null` and no
`--no-gpg-sign`. A planted `.git/hooks/pre-commit` executed as the supervisor user
(reproduced: the hook ran as `user` with `cwd` set to the checkout). `mission.ts:67` already
did this correctly.

**Impact:** in pilot mode or on the non-mission path the agent could write
`.git/hooks/pre-commit` and obtain code execution with the supervisor's privileges. It also
failed outright on hosts with no Git identity configured.

**Fix:** both paths now use the shared `commitAll()` helper: explicit identity,
`core.hooksPath=/dev/null`, `--no-gpg-sign`.

**Status:** fixed.

### H3. The provider-unavailability heuristic misfired on ordinary output

`core.ts:20` matched bare status codes and words such as `authentication`, `capacity`,
`error` and `quota` anywhere in the retained output. Reproduced false positives:

| Output | `unavailable()` before |
|---|---|
| `test failed: expected 403 to equal 200` | `true` |
| `AssertionError: response status 503 in integration test` | `true` |
| `MCP server authentication required for github` | `true` |
| `Model refused: the provider returned an error in tool output` | `true` |

**Impact:** a normal test failure containing a status code put a provider into a 15-minute
cooldown. Enough of those exhausted the pool and parked the objective in `waiting-provider`.

**Fix:** `unavailable()` now requires a transport/provider signal: an HTTP status line,
`status code:`, a reason phrase, quota/rate-limit wording, a socket error, or an
authentication failure. Ordinary test output no longer cools a provider. The corpus above is
a regression test.

**Status:** fixed.

### H4. `runtimeId()` memoisation broke the worker handshake after a rebuild

`core.ts:84-85` cached the hash in a module-level variable. Rewriting the file did not change
the returned hash. `tui.ts:103` compared that cached value against the worker's freshly
computed one.

**Impact:** after `npm run build` while the TUI was open, `ensureWorker` saw the new worker as
"outdated", killed it, started another, then never matched the stale hash and threw
`Worker runtime handshake failed. No new objective queued.` Every new objective failed until
the TUI itself was restarted.

**Fix:** `runtimeId()` is no longer memoised and includes size and mtime, so a rebuild is
visible to a long-lived console.

**Status:** fixed.

### H5. `loop retry` took the worker lock

`commands/loop.ts:38` called `s.claim()` before mutating the goal. A second `claim()` while
the first process was alive threw `Another Forge Loop worker is active.`

**Impact:** the TUI starts a detached worker that stays alive, so the CLI retry command failed
exactly when an operator needed it.

**Fix:** retry uses `Store.update()` inside a single `BEGIN IMMEDIATE` transaction and no
longer claims the worker lock.

**Status:** fixed.

### H6. CI was reported as passed with zero effective checks

`delivery.ts:73` accepted `SKIPPED` and `NEUTRAL` as passing. A rollup of
`[{conclusion:"SKIPPED"},{conclusion:"SKIPPED"}]` returned `passed`, which became
`pr-verified`.

**Impact:** a PR whose checks were all skipped (path filters, no required checks) was labelled
verified and could be merged by a human who trusted the label.

**Fix:** `observeCI()` requires at least one `SUCCESS`; an all-`SKIPPED`/`NEUTRAL` rollup
stays `pending`.

**Status:** fixed.

### H7. No deadline on `waiting-provider` or `waiting-ci`

`core.ts:164-170` set `nextAt` 15 minutes out for provider waits; `core.ts:182-192` re-polled
CI every 30 seconds. Neither had a maximum.

**Impact:** an objective could wait forever with no operator-visible stall. With an empty
`statusCheckRollup`, `observeCI` returned `pending` and the worker issued a `gh` call every
30 seconds indefinitely.

**Fix:** `maxWaitMs` (default 24 h, policy-configurable) bounds provider and CI waits;
exceeding it moves the goal to `blocked` / `blocked-ci` with a `wait-timeout` / `ci-timeout`
event.

**Status:** fixed.

### H8. The worker lock had no age or heartbeat

`core.ts:91` stored only `(id, pid)`; `claim()` (`core.ts:118-126`) probed
`process.kill(pid, 0)`.

**Impact:** after `SIGKILL` or a reboot the row survived. PID reuse then made `claim()` refuse
forever, and there was no CLI recovery path.

**Fix:** the worker row now carries `started` and a 15 s heartbeat; a lock whose heartbeat is
older than 120 s is stale and can be taken over. `loop unlock` clears a confirmed-stale lock.

**Status:** fixed.

### H9. stdout and stderr were merged before JSON parsing

`core.ts:52` appended both streams to one `output` buffer. `prepareRepository`, `observeCI`
and `publish.inspect()` all `JSON.parse`d that buffer.

**Impact:** any `gh` deprecation or auth warning on stderr turned a successful call into an
opaque `SyntaxError`, and the objective blocked.

**Fix:** `RunResult` exposes separate `stdout` and `stderr`; all `gh` JSON parsing uses
`stdout` when present.

**Status:** fixed.

### H10. Secret detection was filename-only

`delivery.ts:45` matched `.env`, `id_rsa`, `id_ed25519` and `*.pem|p12|key` in
`git status --porcelain` output.

**Impact:** a hardcoded key inside `src/config.ts` was committed and pushed. `secrets.json`,
`credentials.yml` and `foo.pem.bak` were not matched at all.

**Fix:** `scanForSecrets()` inspects added lines of the staged diff for key formats and
credential assignments, in both the legacy and mission commit paths.

**Status:** fixed.

### H11. `/ask` ran an unsandboxed agent

Answer goals never set `g.mission`, so `invoke` (`core.ts:148`) took the unsandboxed branch.
The `plan` agent and the prompt are not a security boundary.

**Impact:** a prompt-injected answer could read the user's files and environment with no
filesystem or process isolation.

**Fix:** strict isolation is now honoured for answer goals, and the research workspace is
git-initialised so it can be bound. The default remains pilot and is documented.

**Status:** fixed.

### H12. Reservations were never released on launch failure

`core.ts:99-107` inserted the reservation before spawning; `core.ts:150` returned `failed`
without touching it when `spawn` threw.

**Impact:** a missing or broken `opencode` binary burned `objectiveUsd` with zero actual spend
until the objective blocked.

**Fix:** `Store.releaseReservation()` deletes the reservation when the child never starts.

**Status:** fixed.

---

## Medium

- **M1. `validateConfig` threw a raw `TypeError` for a non-string model id** — `core.ts:28`
  called `provider(m.id)` before any type guard. Fixed: ids are type-guarded first, and
  traversal-shaped ids are rejected.
- **M2. The TUI re-read the full event ledger every second** — `tui.ts:123` called
  `store.history()` (no `LIMIT`) for every goal on a 1 s timer. Fixed: `eventsSince(id, lastSeen)`
  plus a tracked maximum event id.
- **M3. Cloned workspaces were never cleaned up** — `delivery.ts:15` created
  `$FORGE_LOOP_HOME/workspaces/<uuid>` per objective. Fixed: `pruneWorkspaces()` removes clones
  older than seven days before each clone.
- **M4. `worker.log` grew unbounded** — `tui.ts:91`. Fixed: rotation to `worker.log.1` past
  5 MB.
- **M5. Missions had no global attempt ceiling** — `mission.ts:134` checked per-task attempts
  only. Fixed: `missionMaxAttempts` (default `maxAttempts * 8`) bounds a whole mission.
- **M6. `identity()` accepted `..` in the base ref** — `mission.ts:40`. Fixed: `.`/`..`
  segments and leading dashes are rejected.
- **M7. The Docker image was pinned by tag, not digest** — `isolation.ts:72`. Fixed: the image
  is overridable via `FORGE_LOOP_DOCKER_IMAGE` and validated; operators are directed to pin a
  digest.
- **M8. `gh pr create` values could start with `-`** — `delivery.ts:60`, `mission.ts:90`.
  Fixed: `--title=` / `--body=` are used.
- **M9. SIGINT did not promptly stop an in-flight `advance`** — `commands/loop.ts:42`.
  Fixed: the worker force-exits 10 s after SIGINT/SIGTERM if the stage has not finished.
- **M10. No database integrity check or backup** — `core.ts:88-92`. Fixed: `PRAGMA quick_check`
  on open and `synchronous=FULL`.
- **M11. Blind full-row upserts could clobber concurrent writes** — `core.ts:96`. Fixed:
  `Store.update()` serialises read-modify-write under `BEGIN IMMEDIATE`.
- **M12. The default `npm ci` ran lifecycle scripts unsandboxed** — `tui.ts:167`. Fixed:
  `--ignore-scripts`.
- **M13. `connect` wrote `opencode.json` non-atomically** — `tui.ts:204`. Fixed: temp file plus
  rename.
- **M14. `loop retry` detected interrupted model calls by string match** —
  `commands/loop.ts:38`. Fixed: a structured `Goal.interrupted` flag set from the model
  outcome.
- **M15. No backoff between legacy build attempts** — `core.ts:229-233`. Fixed: failed checks
  back off exponentially (1 s to 30 s) before the next build attempt.

## Low

- **L1.** `run()` registered per-call `SIGINT`/`SIGTERM` listeners (`core.ts:50`).
  *Accepted:* they are removed on `close`/`error`, and the timeout guarantees `close`, so no
  unbounded leak remains.
- **L2.** `mission.ts:30` treated a 64000-character output as an error, but `run()` truncated
  at exactly 64000. Fixed: `RunResult.truncated`.
- **L3.** `seal()` did not verify the committer identity (`mission.ts:68`). Fixed: the
  checkpoint verifies the Forge Loop committer.
- **L4.** `observeCI` accepted `NEUTRAL` as passing (`delivery.ts:73`). Fixed with H6.
- **L5.** `isEngineeringRequest` (`tui.ts:62`) routed short objectives such as "Fix it" or
  "Update" to the answer path. Fixed: a short imperative is engineering work; an explicit
  question word is a question.
- **L6.** `notify` (`tui.ts:87`) wrote to stdout while the user was typing. Fixed:
  notifications are buffered while a command runs and flushed when idle.
- **L7.** `Store.reserve` uses a UTC calendar-month window (`core.ts:100`).
  *Accepted:* documented behaviour, not a defect.
- **L8.** `loop status` / `loop run` / `loop retry` never closed the database handle.
  Fixed: every CLI command closes its store handle.

---

## Suggested order

1. **H2, H1, H11** — close the privilege-escalation and policy-bypass paths first.
2. **H4, H5, H8** — make the worker lifecycle recoverable.
3. **H3, H6, H7** — stop false cooldowns and false verification.
4. **H9, H10, H12** — make parsing, secret scanning and budget accounting trustworthy.
5. **M1–M15** — mechanical follow-ups.
