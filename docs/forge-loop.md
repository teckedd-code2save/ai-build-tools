# Forge Loop V1 (experimental)
The existing Forge generate command is unchanged. Loop uses OpenCode with two or three independently authenticated providers, a SQLite checkpoint database, trusted check commands and cheap-first fallbacks. It is a local verification pilot, not a production deployment system yet.

## InstaBox rehearsal
Use a dedicated disposable Standard machine or other isolated Linux environment with Node 24 LTS, Git and OpenCode installed. Do not run this with production credentials or privileged Docker sockets. OpenCode permissions must be configured to restrict tools; the prompt is not a security boundary. Keep the policy and state outside the agent checkout. Use provider-side spending limits and disable paid overages. Authenticate locally and run `opencode models` to discover valid model IDs. Install Forge skills with the Loop init command below; use only trusted skills and MCP servers.

From cli/, install dependencies and build:
```sh
npm ci
npm run build
npm test
node dist/index.js loop --help
node dist/index.js loop init --workspace /path/to/disposable-checkout
node dist/index.js loop doctor --workspace /path/to/disposable-checkout
```
The prompt-first terminal console is available with `node dist/index.js loop` or `node dist/index.js loop tui --workspace /path/to/isolated-checkout --config /path/to/trusted-policy.json`. Type a question or objective and press Enter; ordinary questions use the model without engineering checks, and /ask or /goal overrides routing. The first prompt can discover DeepSeek models automatically. /result reads a persisted answer; current research requires usable search tools. events are printed chronologically while the worker runs. `/help` lists commands, `/status` lists objectives, `/history [id]` inspects events, `/usage` shows accounting, `/models` shows configured providers, `/workspace [path]` and `/policy [path]` select the trusted target and policy, and `/quit` exits without stopping the worker. `/setup` creates a non-overwriting DeepSeek pilot policy, discovering Flash and Pro from OpenCode. It does not authenticate or buy credits. Keep `FORGE_LOOP_HOME` on persistent storage. A detached worker does not survive machine shutdown; `/start` resumes eligible work. The current console does not enable deployment.

Create a trusted JSON config outside the target checkout. Replace example IDs with authenticated provider/model IDs. Set checks to actual trusted commands for the repository, not arbitrary commands supplied by the model. Example:
```json
{
  "models":[
    {"id":"deepseek/REPLACE","reserveUsd":0.03,"roles":["build","review"]},
    {"id":"google/REPLACE","reserveUsd":0.04,"roles":["build","review"]},
    {"id":"openai/REPLACE","reserveUsd":0,"roles":["build","review"]}
  ],
  "monthlyUsd":5,"objectiveUsd":0.25,"maxAttempts":3,"timeoutMs":300000,
  "checks":[["npm","test"]]
}
```
Zero reserve is only appropriate for confirmed subscription-only access without automatic paid overage. Costs are conservative reservations and observed CLI event costs, not a guaranteed provider-side cap: OpenCode may omit usage events and a single invocation may exceed its reservation. Provider-side hard caps are required for unattended paid use.

```sh
node dist/index.js loop run "Fix a small reproducible bug" --workspace /path/to/disposable-checkout --config /path/to/trusted-policy.json
node dist/index.js loop start
node dist/index.js loop status
node dist/index.js loop usage
# inspect the event ledger for an objective
node dist/index.js loop history <objective-id>
```
The loop starts a fresh model session with the objective and concise feedback. On a quota/auth/provider error it records a provider cooldown and selects another eligible provider. If none is available it waits and rechecks after 15 minutes rather than discarding the objective. If the build and checks are complete but a review provider is unavailable, the loop persists that review checkpoint and resumes review without repeating the build. It does not loop endlessly on engineering failures: attempts are bounded. After a crash it blocks an in-flight goal for workspace reconciliation; queued work and provider cooldowns persist. One worker per state database. Retry an interrupted objective only after inspecting the workspace. Independent review uses OpenCode's plan agent with a different provider, not a security sandbox. Checks are executed locally and a successful result is verified-local, not a release.

### First-provider rehearsal
If only DeepSeek is authenticated, explicitly set `"singleProviderPilot": true` and configure one model with both roles. This only enables a disposable local rehearsal: the review runs in a separate session but may use the same provider, and completion is labeled `verified-pilot`, not `verified-local` or a release. Remove that flag and configure two or three providers for regular cross-provider evaluation. A pilot does not authorize new purchases or a production deployment. `loop usage` shows reservations/observations and the number of invocations with unknown reported cost; `loop history` shows the durable objective event ledger.

Remaining: automatic isolated workspace provisioning, MCP configuration adapter, robust complete-session usage reconciliation, automatic recovery from interrupted model/review stages, webhooks/scheduler wake-up for InstaBox, GitHub delivery, GroundControl MCP release and post-deployment acceptance, and real authenticated integration tests. No production mutations in this pilot.

## GitHub delivery pilot
Authenticate the official GitHub CLI on the machine with `gh auth login` and configure Git credentials using `gh auth setup-git`. Select `/repo owner/name` in the prompt. Each engineering objective clones an isolated branch, runs trusted checks/review, commits and pushes, opens a PR and monitors its exact SHA's CI. No automatic merge or production deployment; a same-provider pilot is not independent verification. If CI fails, the objective is marked blocked-ci rather than silently merged. `/connect` checks CLI authentication and reports the existing OpenCode MCP catalog. GroundControl and Vercel require their own authenticated runtime MCP connections and explicit target grants; no deployment is triggered by this pilot. Existing GitHub/Vercel Git integration may trigger external preview builds when a branch is pushed. The agent and supervisor still share an OS account; do not use production credentials or treat the prompt as a sandbox.

Use `/connect github` for official GitHub CLI login, `/connect vercel` for Vercel OAuth, or `/connect gc https://YOUR_GROUNDCONTROL_DOMAIN/mcp` for an enrolled GroundControl instance. `/connect context7` adds the public documentation MCP. These preserve existing JSON MCP entries and rely on OpenCode's own authentication. They are connection setup commands, not automatic production deployment adapters. An existing JSONC config is not overwritten. Confirm the selected deployment grant before any mutation.

### Headless GitHub login recovery
Use `/connect github` inside Forge Loop. It checks the current account first, launches the official GitHub device flow without opening a remote browser on Linux, and verifies account identity before configuring Git credentials. Open https://github.com/login/device on your own phone or computer and enter the one-time code displayed by gh. If the device service fails, retry the command or use `/connect github token` to invoke GitHub CLI's native interactive credential flow. Never paste a token into the Forge prompt or slash command. Forge does not store a second copy of the credential. External network or GitHub service failures can still prevent login; no success is reported until account and credential-helper checks pass.

Delivery objectives require nonempty repository changes (excluding installed Forge skills) before review and again before accepting it. Empty model responses trigger corrective feedback within the existing budget and attempt limits. `/inspect [id]` shows the workspace and feedback. After rebuilding Forge, `/restart` restarts an idle detached worker to load the new implementation; it refuses while active work is pending. Tool event counts are diagnostic counts from the retained output, not proof of complete accounting.

Review covers the local implementation, not commits or PR creation, which are supervisor-owned subsequent steps. A malformed reviewer verdict blocks without discarding changes or automatically spending more on rebuilding. For a blocked undelivered GitHub objective, `/deliver-draft <id>` explicitly requests recovery of the existing checkout, reruns trusted checks and opens an unverified draft pull request without model calls. A passing CI result is `draft-ci-passed`, not `pr-verified`; human review is required.

## Mission supervisor (experimental)
With a GitHub repository selected, a natural-language engineering objective or /goal now starts a bounded mission. /mission explicitly requests this path. A read-only planner returns a validated ordered graph of up to eight tasks; the supervisor persists its phases and task dependencies in SQLite, executes one task at a time, seals actual Git commits, reruns trusted checks, verifies each exact commit, and performs a final integration check and review before reconciling PR delivery. Malformed verdicts retry the review only. Interrupted model calls stop for reconciliation, while deterministic checks and delivery can resume. Same-provider pilot PRs are labeled pr-verified-pilot. /inspect reports tasks and phase; /status reports a worker/runtime fingerprint. The default pilot budget is unchanged; multi-task work may pause for budget. No autonomous merge or deployment, OS-level sandbox, browser adapter, or multi-repository scheduler is provided by this change. Run only trusted repositories on the dedicated pilot machine; Git checkpoint validation is not filesystem isolation. Existing legacy goals are not automatically migrated.

## Strict mission execution
New GitHub missions require Linux bubblewrap by default. Install the distro bubblewrap package and use a standalone Linux OpenCode binary (or a system installation), system Node or standard NVM Node. /doctor checks that a dedicated clone is mountable with a read-only .git, no Docker socket, and no inherited deployment tokens. Strict execution maps only the checkout, read-only system tooling and fresh disposable HOME; Git metadata is read-only. Planner/reviewer get a read-only checkout. Model invocation receives only the selected provider API credential from its standard environment variable or OpenCode v1 auth.json, not OAuth, GitHub, MCP, SSH or Vercel credentials. Models still need network and can access the selected provider credential; this is filesystem/process isolation, not an egress firewall or secretless inference gateway. Do not put production secrets in checkouts or expose privileged unauthenticated localhost services. Unavailable isolation blocks rather than falling back. An explicit trusted policy isolation:"pilot" preserves the old unisolated test path, not suitable for serious work. Trusted setup commands run in an isolated network-enabled process; trusted checks and optional browserChecks run without external network, with an ephemeral home and no provider credentials. Browser checks can use repository-installed Playwright with a compatible installed browser (e.g. system Chromium); no browser is silently downloaded. Keep generated reports ignored or outside tracked files. /resume preserves the stage and reservations; an operator must explicitly update trusted policy to increase budget, and ambiguous interrupted model calls are not blindly replayed. Final integration failures can schedule up to two bounded repair tasks. No new paid services are introduced.

For a no-model host preflight, run `node dist/index.js loop doctor --workspace .. --strict` from the CLI directory. The ordinary CLI doctor checks OpenCode availability only. The strict probe does not call a model, reserve credits, or deploy. Pausing for a provider or budget preserves earlier implementation evidence and records a separate pause reason.

Nested hosts such as InstaBox may reject mounting a new procfs even when namespaces work. Forge probes private procfs first; only a specific proc mount permission denial permits a second probe with an empty private tmpfs at /proc. The host procfs is never mounted, namespaces and capability dropping remain enabled, and arbitrary command failures do not trigger execution retries. Strict doctor also checks Node and Git inside the sandbox. Some tools may require procfs and fail safely on the nested host; this requires actual host verification.

Strict doctor now also starts the actual OpenCode executable in the same network-enabled read-only sandbox used by planning/review, with an empty credential store, and checks its version and run help. This is a zero-model-call probe; it does not establish provider connectivity. Failed model sessions persist a classified diagnostic and exit status without writing raw agent output or credentials to the supervisor event log.

Nested OpenCode workers: CI reproduced a Bun abort with empty procfs, even with a synthetic executable link. When the ordinary Bubblewrap proc mount is denied but the empty-proc probe succeeds, Forge now uses a local Docker worker (node:22.23.3-bookworm) with a private container PID namespace, read-only root, no added capabilities, no new privileges, non-root UID, ephemeral home and no mounted Docker socket. The supervisor alone uses the local Docker daemon. The image is pulled if missing; checks have no network, ordinary model calls use bridge networking. No host procfs bind and no unisolated fallback. Local daemon access is a prerequisite; CI verifies the Docker path and the original private-proc path using a real OpenCode executable and fake model API. Docker is a different isolation backend and requires host compatibility verification.

Checkpoint recovery: successful builder calls enter a durable seal phase before Git mutations. The supervisor commits with an explicit Forge Loop identity, disables hooks and signing only for that commit, persists the staged tree hash and reconciles an already-created commit by exact parent/tree/message. `/resume` retries the checkpoint rather than the builder. Older missions blocked by the specific `Git evidence command failed or exceeded output limit: -c` failure can migrate their completed active build directly to seal. Git errors classify common infrastructure causes without dumping repository content.

## Hardening defaults

The policy may set two optional ceilings. `maxWaitMs` (default 24 hours, minimum one minute)
bounds how long an objective may sit in `waiting-provider` or `waiting-ci` before it is moved
to `blocked` / `blocked-ci` with a `wait-timeout` / `ci-timeout` event. `missionMaxAttempts`
(default `maxAttempts * 8`) bounds a whole mission rather than each task. Both are validated
by `validateConfig`.

Isolation is selected explicitly. A mission defaults to `strict`; a legacy objective or an
answer defaults to the unisolated `pilot` path unless the trusted policy sets
`"isolation": "strict"`. With `strict`, the model, trusted checks and answers all run inside
the sandbox; the answer workspace is a git-initialised scratch checkout so it can be bound.
The console still treats a missing bubblewrap as a hard failure rather than falling back.

Delivery is supervised and fail-closed. Commits use an explicit Forge Loop identity with
repository hooks disabled and signing off, so repository-controlled hooks cannot execute with
the supervisor's privileges. Staged content is scanned for common key formats and credential
assignments before a push; a match refuses delivery without echoing the secret. A PR is only
`pr-verified` when at least one CI check reports `SUCCESS`; an all-skipped rollup stays
pending. The Docker worker image can be pinned by digest with `FORGE_LOOP_DOCKER_IMAGE`.

The worker writes a heartbeat every 15 seconds. A lock whose heartbeat is older than two
minutes is treated as stale and may be taken over; `forge loop unlock` clears a lock after an
operator confirms no worker is running. `forge loop retry` no longer takes the worker lock, so
it works while the console's detached worker is alive. Goal writes from the console and the
worker are serialised in a single SQLite transaction.
