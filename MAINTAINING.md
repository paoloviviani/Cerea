# MAINTAINING.md: how to keep this project going

This is the handoff guide for whoever works on Cerea next: a person, or a
coding agent running in Cerea's own /code panel through galopin. It is written
so a careful but less experienced model can follow it step by step. It says
what the project is, the rules that are not negotiable, how a change is made,
verified and released, and the traps that have already cost time.

`AGENTS.md` holds the commands, layout and test setup; `docs/dev/` has the
per-subsystem reference. Read this file first, then `AGENTS.md`, then the
`docs/dev/` page for the area you touch.

## 1. What this is

Three repositories, one product. All are owned by Paolo Viviani (the owner).

| Repository             | What                                                                                                                                                                         | Released as                                                                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Cerea** (this one)   | The chat app (SvelteKit, a fork of huggingface/chat-ui), the `/code` panel for coding agents, **galopin** (the Go machine agent, `agent/`), and the **deploy kit** (`kit/`). | Tag `vX.Y.Z`: image `ghcr.io/paoloviviani/cerea:X.Y.Z`, the kit at that tag, the `stable` branch, a GitHub release. |
| **Pystino**            | The model gateway: OpenAI-compatible `/v1`, accounting, quotas, redaction, OIDC sign-in, admin console. Cerea talks to it only over `/v1`.                                   | Tag `vX.Y.Z`: images `pystino-gateway`, … The kit pins one Pystino version.                                         |
| **ai-stack** (private) | Decision records (ADRs, `docs/adr/NNNN-*.md`, numbered across all repos), reports, roadmap. No code.                                                                         | Not released.                                                                                                       |

Code and docs cite ADRs by number ("ADR 0093"). If you cannot read ai-stack,
the number is still the reference; ask the owner for the text when a decision
matters.

How it runs for an operator: `kit/get-kit.sh` fetches the kit at the tag
`stable` points to; `./configure` writes `.env`; `docker compose up -d` runs
Caddy (proxy), Authelia (sign-in), the Pystino gateway, Mongo, the chat and
helpers. Upgrades: `sh kit/get-kit.sh --upgrade`, then
`docker compose pull && docker compose up -d --wait` in `kit/`. A coding
machine runs galopin (`galopin run`, usually as a systemd user unit), which
drives `opencode` and connects to Cerea over WSS.

## 2. Rules that are not negotiable

1. **AI attribution in commits is allowed and not checked** (the owner's
   decision, 2026-11-12: the hook, the CI step and the always-on workflow
   that enforced a "Claude only" rule were removed). Never pass `--author`;
   the commit identity is the owner's git config.
2. **Licences.** All first-party code is Apache-2.0. Describe the policy as
   "OSI-approved licences". Dependencies: permissive is fine; MPL unmodified is
   fine; GPL/AGPL only as a separate process; anything non-OSI needs the
   owner's approval. Never mention a previous licence of the project or a
   former employer in code, docs or commit messages.
3. **Visibility is the owner's call.** Never make a repository, package or
   image public, or private, without being asked.
4. **Operators follow `stable` or a tag, never `main`.** `stable` moves only
   after the fresh-kit test passes (section 5).
5. **`main` stays clean.** Work on a branch; merge with `--no-ff` and a real
   message. Never push a commit whose subject starts with `WIP` to `main`.
   PRs are merged with a merge commit (`gh pr merge --merge` with a real
   subject and body), never rebase- or squash-merged; between v0.66.0 and
   v0.67.12 every merge was a rebase, and the history lost its PR boundaries.
6. **New features are the owner's decision.** Fix bugs freely; propose
   features with a recommendation and wait for a yes. When the owner chooses
   between options, do what was chosen, not a variant.
7. **Report the truth.** A test that failed is reported with its output. A
   step that did not run is "not run", never "passed". "Done" means verified.
8. **Never touch the owner's live deployment unless explicitly directed.**
   That means any running stack serving users, wherever it runs (including a
   live stack on the development box), and the owner's own galopin. You
   publish releases; the owner upgrades, or tells you to do one specific
   update. Reading logs or status is fine.
9. `paoloviviani/cerea-deploy` is **archived** (the kit moved into `kit/` at
   v0.5.0). Never push there.
10. **GitHub issues are always up to date.** The owner's rule, 2026-12-01.
    Every piece of open work that has an issue is reflected there: say on the
    issue when work starts (with the branch or PR), link the PR that fixes it
    (`Fixes #N`), and close it when it ships, with the release that carries it.
    An issue that has shipped is never left open. The backlog
    (`ai-stack/reports/backlog.md`) may hold more than the issues, but never
    less: every open issue has a backlog row that links it, checked whenever
    the backlog is updated (`gh issue list --state open`). On 2026-12-01 four
    open issues had no row, one of them (#281) shipped a month earlier.

## 3. Where things are

| You are changing…                                           | Look at                                                                                                                                                           | Docs to update                                                       |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Chat streaming, final answers, message content              | `src/lib/server/textGeneration/`, `src/lib/server/generation/applyUpdate.ts`, `src/lib/utils/mergeFinalAnswer.ts`, `src/lib/components/chat/ChatMessage.svelte`   | `docs/chat.md`                                                       |
| Models, custom models, global prompt                        | `src/lib/server/models.ts`, `docs/dev/models.md`                                                                                                                  | `docs/chat.md`, `docs/configuration.md`                              |
| Projects, knowledge, attachments                            | `docs/dev/knowledge-projects.md`                                                                                                                                  | `docs/knowledge.md`                                                  |
| Look and feel (fonts, colours, density)                     | `src/styles/tokens.css`, `src/styles/main.css`, palettes (`scripts/generate-palettes.mjs`)                                                                        | screenshots (section 4)                                              |
| The /code panel (browser side)                              | `src/lib/components/code/`, `src/routes/code/`, `src/lib/server/code/`                                                                                            | `docs/code-panel.md`                                                 |
| The machine link, ops, events                               | `src/lib/server/code/machines.ts` (Cerea), `agent/PROTOCOL.md` (the contract), `agent/*.go`                                                                       | `agent/PROTOCOL.md` first, then `agent/README.md`, `docs/galopin.md` |
| galopin permissions (Deny/Ask/Allow, ceiling, agent tools)  | `agent/internal/permrules/`, `agent/permissions.go`, `agent/agenttools*.go`                                                                                       | `agent/README.md`, `docs/agent-permissions.md`                       |
| Scheduled actions                                           | `src/lib/server/schedules/` (incl. `chatScheduleExecutor.ts`, `grants.ts`), `src/lib/server/code/scheduleAgentExecutor.ts`, `src/lib/server/code/machineCalls.ts` | `docs/schedules.md`, AGENTS.md "Scheduled actions"                   |
| Stored files (attachments, deliverables, uploads, previews) | `src/lib/server/blobs/` (`BlobStore`; never `GridFSBucket` or an S3 client elsewhere), `docs/dev/file-storage.md`, `scripts/blobs-migrate.mjs`                    | `docs/storage.md`, `docs/configuration.md`, `kit/README.md`          |
| The deploy kit                                              | `kit/` (`configure`, `compose.yaml`, `get-kit.sh`, `tools/pin`)                                                                                                   | `kit/README.md`, `docs/deploy*.md`, `kit/CHANGELOG.md`               |
| Release machinery                                           | `scripts/release/`, `.github/workflows/`                                                                                                                          | `docs/dev/releasing.md`                                              |

Workflows: `ci.yml` (lint, check, server/ssr tests and galopin's Go checks on
every push to `main` and every PR; the Svelte `client` tests on pushes,
weekly and by hand, not on PRs; changes only to `docs/`, `kit/` or Markdown
run nothing), `kit.yml` (kit tests, compose and Caddyfile checks, shellcheck
of `get-kit.sh`), `opencode.yml` (galopin against real opencode, pinned and
latest), `images.yml` (run by hand on a tag; publishes the image),
`contract.yml` (Cerea against a pinned Pystino), `docs.yml` (the strict docs
build, published to GitHub Pages). **End-to-end Playwright tests are not in
CI**: run them yourself for UI and flow changes.

Two docs pages are includes, so edit their source: the site's _Development_
page is `CONTRIBUTING.md` and _The deploy kit_ is `kit/README.md` (write
links in both as absolute URLs). `docs/source/` is upstream chat-ui's
documentation, kept as written and not part of the site.

## 4. Making a change, step by step

1. **Branch** from up-to-date `main`: `git switch -c fix/<short-name>`.
2. **Read before writing.** Find the code path with `grep`; read the
   `docs/dev/` page for it. Look for an existing helper before writing one.
3. **Change the smallest thing that fixes it.** No drive-by refactors. Match
   the surrounding style and comment density.
4. **Write the test that fails without your change**, then make it pass. Check
   it really fails on the old code (temporarily revert your fix, run it, put
   the fix back). A test that passes either way proves nothing.
5. **Run the checks** (AGENTS.md "Verifying a change" has the full list):
   - `npm run check` and `npm run lint` (ignore a generated `site/` directory:
     it is a docs build output, not source);
   - the specs next to what you changed: `npx vitest run --project=server <files>`;
   - Svelte component tests are the `client` project and are NOT part of
     `npm run test`; run them in the Playwright image (AGENTS.md has the
     command);
   - e2e for UI flows: `npx playwright test tests/<file>.spec.ts --project=chromium`;
   - galopin: `cd agent && go vet ./... && go test ./...`, and the
     real-opencode tests when you touch permissions, tools or the backend.
6. **UI changes get screenshots** at 1440 and 390 wide (and dark mode if
   colours changed). Look at every one before saying it is fine.
7. **Docs in the same change.** Behaviour visible to users goes in `docs/`; a
   contract change goes in `agent/PROTOCOL.md`; a non-obvious design decision
   goes in AGENTS.md or its `docs/dev/` page. Build the docs with `--strict`.
   A decision that changes a security boundary, the runtime architecture or a
   wire contract gets a draft ADR in `docs/dev/` in the same PR; the owner
   moves it to `ai-stack/docs/adr`.
8. **Commit** with a message that says _why_ (the bug, the rejected
   alternative), not a list of files.
9. **Merge**: `git switch main && git pull --ff-only && git merge --no-ff <branch>`,
   push, and wait for CI on `main` to go green before releasing.

### Changing the machine protocol (Cerea ↔ galopin)

Old galopins stay in the field for a long time, and the owner updates machines
by hand. So:

- Every new op, frame or field is **optional and advertised**: galopin adds a
  capability to its `hello` (backend `capabilities`), Cerea adds a feature to
  its `welcome`. The other side treats "absent" as "not supported" and shows a
  clear message ("update galopin on this machine") instead of failing.
- **Cerea's `hello` schema drops unknown keys.** A new capability must be added
  to that zod schema (`src/lib/types/machineProtocol.ts`) first, or Cerea never
  sees it; then `npm run protocol-schema`, the Go struct, a fixture, and
  `go test` in `agent/` (the zod schema is the source: ADR 0165).
- An unknown op is answered `unsupported`; unknown frames are ignored. Test
  both directions: new Cerea with old galopin, and the reverse.
- The release note must say whether machines need the galopin update (re-run
  the install line from the pairing dialog, then
  `galopin service restart`).

### Bumping opencode

galopin pins one opencode release (`agent/packaging/opencode-version`).
`opencode.yml` runs the whole real-opencode suite against the pin and against
the latest release and reports when latest passes. Follow `agent/README.md`
("opencode releases") to bump: `agent/packaging/bump-opencode.sh <version>`
changes the pin and its copy in `src/lib/codeEnrollCommand.ts`; run the
suite it prints, then update the docs that name the version. Pystino names the
same release in `apps/gateway/src/gateway/client_scripts/opencode-install.sh`
and `docs/coding-agents.md`: change both there too.

### Routing eval

`scripts/routing-eval.ts` checks, against a real model, which tool or document body the assistant
chooses for about 55 requests (native documents, Office files, files and search tools, coding agents,
background tasks). It is local and on demand, never in CI, and spends a real model's tokens.

- **Endpoint and model.** The owner's Qwen4 on the DGX Spark: `OPENAI_BASE_URL=http://192.168.85.88:8000/v1`,
  `MODEL=Qwen/Qwen4-35B-A3B-FP8`. It is the production model and may be serving something else
  (a bake-off): the script is sequential (concurrency 1); keep it that way.
- **Key.** It is in `~/qwen4-test/api.key` on the Spark (`ssh -o BatchMode=yes cpe-user@192.168.85.88`).
  Copy it into a mode-600 file (`umask 077`) and pass it as `OPENAI_API_KEY="$(cat file)"`; never print it,
  paste it into a brief or commit it, and delete the file afterwards.
- **Run.** `node scripts/routing-eval.ts --list`, then `REPEAT=3 CASE=id,id node scripts/routing-eval.ts`
  (no `CASE` runs all). The table and the hit rate go to the console, the transcripts to `eval-output/`
  (not committed). State the repeat count with any score.

## 5. Releasing

Small, frequent releases; every release gets a changelog entry and a GitHub
release. Version: patch for fixes, minor for features.

Batch fixes: a release carries what is ready on main at a natural point, not
one fix each (0.67 needed 12 patch releases in three days). Release a single
fix alone only when it blocks users right now, and say why in the release
notes.

1. On `main`, write the release commit:
   - `npm version X.Y.Z --no-git-tag-version`;
   - `python3 kit/tools/pin --cerea X.Y.Z` (and `--pystino P.Q.R` if the
     gateway changed), then `python3 kit/tools/pin --check`;
   - a `## vX.Y.Z — YYYY-MM-DD` entry at the top of `kit/CHANGELOG.md`, with
     the pins line, written for operators: what changed for them, and whether
     machines need the galopin update;
   - commit "Release vX.Y.Z", push.
2. Run `scripts/release/release.sh X.Y.Z`. It checks the release commit,
   waits for `ci` and `kit` (only those two), tags, builds the image, checks it pulls without a login, runs
   the fresh-kit test (`scripts/release/fresh-kit-check.sh`), moves `stable`
   and creates the GitHub release. It stops at the first failure and says
   which step. A release is done only when it prints `released vX.Y.Z`.
   It does **not** wait for the `opencode` workflow, which runs galopin against
   real opencode: when `agent/` changed, watch that run yourself
   (`gh run list --workflow opencode.yml`) before or while releasing, and do not
   announce the release as proven until it is green.
   After the release is published, `release.sh` attaches the desktop app's preview builds
   (`scripts/release/desktop-assets.sh vX.Y.Z`: the `desktop` workflow's artifacts, renamed
   `Cerea-Desktop-PREVIEW-…`, with a SHA256SUMS file and a "Cerea Desktop: preview" section in the
   notes) and prints `desktop preview: attached`. If it prints `NOT attached`, the Cerea release
   is fine; run the named command to retry. Artifacts are kept 90 days; with none left (or a desktop
   change newer than the last build) the script runs the `desktop` workflow on the tag and waits.
3. **The Mac app:** every Cerea release is followed by at least a patch release of the Mac app
   (`paoloviviani/cerea-app`) with this Cerea's galopin inside, so the app keeps galopin in step with
   Cerea (owner rule, 2026-12-28). Once the Cerea tag is there, the app is built, and the release owner
   publishes it as a GitHub release of that repository with its publish script, first in the script's
   check mode. Say in the report to the owner whether it is out.
4. Tell the owner: the version, what changed in a few lines, the upgrade
   commands, and whether machines need the galopin update. Say what was
   verified and what was not, e.g. "not checked on a real Mac"; "done" means
   the user-visible result was checked.

Step 5 of `release.sh` also runs the upgrade check
(`scripts/release/upgrade-check.sh FROM TO`, about 3 minutes with the images already pulled): it
installs the kit at the oldest supported release, seeds a user's data through the chat's API
(a chat with an attachment, a knowledge base with a file, a project with a chat), upgrades to
the new tag the way `kit/README.md` says, and checks sign-in and the data. The oldest supported
release is the one `kit/README.md` "Upgrading" names ("Upgrades are supported from vX.Y.Z or
later"; `release.sh` reads it from there). Raise it when a change makes older installs
unupgradable (a removed migration path, say), in the same commit that says so in the
CHANGELOG; do not lower it without a passing run from the older tag. `--skip-upgrade-check` (or
`SKIP_UPGRADE_CHECK=1`) leaves it out. By hand, from any two releases, run the `upgrade-check`
workflow (Actions, "Run workflow"), or the script on a machine with Docker (it takes the first free
ports from 38080, 38443, 38000 and 38900 upward); it uses its own compose project `upgchk-<pid>` and removes only that.

The fresh-kit test needs Docker, `uv`, `gh`, and ports 80/443 free on the
machine that runs it (or other free ports: set `HTTP_PORT`, `HTTPS_PORT` and `GATEWAY_PORT` (the
gateway's loopback port, 8000), for
example beside a live stack). On a CPU without AVX or a kernel in 6.19 to 7.0.13 it
runs MongoDB 4.4, because `./configure` picks the image from the host (no flag
needed); the MongoDB 8 path is what CI and operators on capable hosts run.

Pystino is released from its own repository (tag, then its `images` workflow);
afterwards pin it in the kit with `kit/tools/pin --pystino` and release Cerea.

## 6. Traps that have already cost time

- **The code-execution backend seam.** Where model code runs is decided in one
  place: `src/lib/server/codeExecution/backend.ts` (`executionBackend()`, from
  `CHAT_CODE_EXECUTION` = `browser` | `server` | `off`; `server` has no
  implementation and logs a warning, then behaves as `off`; admin-only
  deployment configuration, never a user or request value). `execute_code`, the
  scheduled-run exclusion, the system prompt wording, the pause endpoint and
  the client (`codeExecution` in the layout data, `backend.svelte.ts`, which
  gates the sandbox session, auto-run fences, the pause/resume, the wake lock
  and the "keep the page open" hint) all go through it. A server backend must
  implement `ExecutionBackend`: `startRun` (park the call and start the run
  with the conversation's files and the run/deadline limits), `pause`,
  `resolve`, plus the capability fields (`supportsUnattended`, `supportsPause`,
  `toolOffered`, `promptEngine`); then the client reads `server` as a mode that
  does not run in the page. The browser backend parks the turn on the page
  (`parkedCalls`, kind `code`); a page that hides while a run is pending sends
  a beacon to `code-execution/paused`, which extends the parked deadline (never
  shortening it, capped from the first pause by `CODE_PAUSED_WAIT_MS`), and
  restarts the run from the start when it returns.

- **Two copies that must stay in sync.** Final-answer merging exists in
  `src/lib/server/generation/applyUpdate.ts` (stored content) and
  `src/lib/utils/mergeFinalAnswer.ts` (client), and `ChatMessage.svelte`
  renders with the latter's `finalAnswerAddition`. A fix in one place only
  shows the answer twice somewhere else (it happened twice). Same for
  `src/styles/tokens.css`, mirrored byte-identical from Pystino's
  `packages/ui/src/tokens.css`.
- **Whitespace and Unicode.** Streamed text and a provider's final text differ
  in line endings, NFC/NFD and inserted paragraph breaks; compare normalized
  forms, never raw bytes.
- **Layout tests are pixel-sensitive.** A font-size or line-height change
  breaks centring and row-height tests; fix the component (`leading-*`,
  `min-h-*`), do not loosen the test.
- **No AVX is handled.** The in-memory Mongo is 4.4.30 on a CPU without AVX
  (`mongoMemoryVersion()`, plus a user-cache OpenSSL 1.1 for it), so a plain
  `npx vitest run` works there. `TEST_MONGODB_URL=mongodb://localhost:<port>`
  with `--no-file-parallelism` still points the tests at a real Mongo (tests
  then share the database).
- **A flaky test is a bug in the test or the code, never a thing to re-run.**
  The two shapes found so far: counting stream chunks (keep-alives interleave
  by timing) instead of waiting for the event, and a test that detaches a
  client but ends before its generation does, so the generation wakes during a
  later test. Wait for the condition, and end tests with nothing running.
- **Docker builds from a git worktree fail** (`.git` points outside the build
  context). Build from a normal clone.
- **Files written by containers are root-owned** and later break `npm ci` or
  builds with `EACCES`: give them back with
  `docker run --rm -v "$PWD":/x alpine chown -R "$(id -u):$(id -g)" /x/<dir>`.
- **Shell scripts:** CI runs the runner's own shellcheck, and only on
  `kit/get-kit.sh`; run v0.9.0 on every script you touch
  (`docker run --rm -v "$PWD":/mnt -w /mnt koalaman/shellcheck:v0.9.0 <files>`).
  In scripts, check every step explicitly; `set -e` does not stop on a failure
  inside `a && b` or a pipeline.
- **GitHub sometimes answers 500** on push or workflow dispatch. Retry; the
  release script already does, and falls back to the API for the tag.
- **Long-running commands:** wait on them inside your turn. Do not end your
  turn "to wait": nothing wakes you when a background command finishes.
- **Killing processes:** kill only PIDs you started. `pkill -f <pattern>` can
  match your own shell or another agent's server.
- **The `client` test project can fail to load a file under load** ("Failed to
  fetch dynamically imported module"). Rerun that file alone before treating
  it as a failure.
- **A fresh clone or worktree has no git hooks until `npm ci`.** `prepare`
  (husky) creates `.husky/_`, which `core.hooksPath` points at; before that the
  pre-commit formatting silently does not run.
- **Generated files:** `src/styles/palettes.css` comes from
  `scripts/generate-palettes.mjs` (edit the tables there), and `static/pyodide/`
  from `npm run sync-pyodide` (git-ignored). Never edit either by hand.
- **Not everything specified is built.** `agent/PROTOCOL.md` §9 specifies file
  search and watching (`files.find|grep|watch`); none of it exists, and building it is a new feature, so the owner's call.
  (`files.write`, the editor's save, is built: issue #69.)
  Read §9's status line before assuming an op is there.
- **The image build script for the kit is `kit/dev/build.sh`** (docs inside
  `kit/` call it `dev/build.sh`). With `BUILD_LOCK` set it takes that lock
  itself: never wrap it in a `flock` on the same file.
- **The timeout wraps the command, not the lock:** `flock /tmp/heavy.lock
timeout -s KILL 900 <cmd>`, never `timeout -s KILL 900 flock …`. In the
  wrong order the lock WAIT counts against the limit, and a busy box kills a
  job that never started — reported as a failure that has nothing to do with
  the code.
- **opencode unpacks libraries into TMPDIR on every start, and /tmp is tmpfs
  (RAM) on this box.** When an integration test or an agent starts an
  opencode, point TMPDIR at disk (e.g. a per-run directory under `/var/tmp`,
  removed afterwards) and stop the process when done — a leaked `opencode
serve` holds hundreds of MB of RSS and the extraction lands in RAM.
- **galopin's delegation skill is code** (`agent/internal/backend/opencode/skill.go`):
  it describes the agent tools and the `[Scheduled run …]` header that
  `src/lib/server/schedules/runHeader.ts` writes. Change it with them.

- **A path with a space in a `ws+unix://` URL.** The client percent-encodes
  it and never decodes it (macOS "Application Support"), so the connection
  fails. The desktop bridge socket moved to a URL-safe path (0.67.3).
- **Stacked causes.** Fixing the cause that explains the error text and
  calling it done. The Vibe model list needed four fixes (0.67.8 route,
  0.67.10 caps fallback, 0.67.11 and 0.67.12 provider identity, ADR 0125),
  and each was announced as the fix. Verify the user-visible result end to
  end; a test that stubs the layer under suspicion proves nothing about it.
- **A new engine or provider: say per model which models go through galopin's
  proxy** (ADR 0125). A blanket stamp is the 0.67.11 hole.
- **Rerunning past a flaky test is not a fix.** C171, C173, C183 and C192
  were each rerun before being fixed. Fix at the cause (AGENTS.md); the
  2026-10-24 exception allows a rerun only for a confirmed test-only flake,
  and the fix follows at once.
- **The `opencode` workflow.** `release.sh` does not wait for it. When
  `agent/` changed, watch it before announcing (0.67.8 to 0.67.10 were
  announced unchecked).

## 7. Open items (as of v0.10.1, 2026-10-10)

- **Known failures on the build box only.** Six e2e tests fail on the
  development machine and pass in CI: `code-device-revoke` (2),
  `code-machine-p0`, `code-machine-parity` (line 699: the subagent approvals,
  root on Allow), `code-machine-terminal` (the typed command never echoes) and
  `code-tree-reactivity` (line 95). They fail the same way on builds from
  before the latest changes, so they are about that machine, not the code;
  still unexplained. Start by running one alone against a fresh build. When
  running e2e against an external MongoDB, set both `E2E_MONGO_URL` and
  `E2E_MONGO_PORT`, or the test database launcher exits at once ("Process from
  config.webServer exited early").
  Also on the build box, two `tests/chat-artifact-files.spec.ts` cases fail
  the same way on builds from before the latest changes: "the inline file card
  keeps its filename visible when the chat column is narrow (artifact panel
  open)" and "…on a narrow (390x844) viewport" — the `span[title="…"]` name
  never appears in the message. The playwright suite is not in CI, so there is
  no CI verdict for them.
- **Failing on v0.10.0 and v0.10.1, not yet fixed** (so "pre-existing" by the
  rule in `AGENTS.md`, but real):
  - e2e `tests/conversation-streaming.spec.ts:145`, "a second viewer of a live
    generation…": the second tab is redirected to `/login?next=/code`.
- **CI's `check` job** once segfaulted inside `mongodb-memory-server` (a
  rerun passed). The 60 s timeouts it also showed were not the database: the
  `conversationFiles` erasure test attached its second upload's `finish`
  listener after awaiting the first, so a fast upload's event was missed and
  the test hung; fixed in v0.10.2 by attaching both listeners before `end()`.
- Offered to the owner, not decided: a drag-to-resize sidebar; running each
  scheduled run in its own git worktree (galopin already has
  `workspace.create {worktree}` and `workspace.archive {removeWorktree}`).
- Scheduled actions for **chat** (issue #51) are built: a `"chat"` executor on the
  kind-agnostic framework (`src/lib/server/schedules/chatScheduleExecutor.ts`). A run is the
  conversation route's own turn, authenticated with an access token refreshed from the
  person's **background grant**: one OIDC refresh token per person, written by every login
  (`offline_access` is added to the login's scopes when the issuer lists it), sealed like connector
  tokens, shared by browser sessions and runs through one serialised, rotating refresh
  (`schedules/grants.ts`; `auth.ts`'s session refresh goes through it when a grant exists).
  No gateway keys: nothing is added to the Pystino console. Each schedule has an Ask/Allow
  permission mode never looser than the user's approval setting; a scheduled run in Ask
  refuses every tool that needs approval. The assistant makes schedules through the
  `schedule` tool, which follows Ask/Allow/Auto like any acting tool (a grant never covers it,
  and a turn nobody started asks). Open: the refresh path
  is unit-tested against a faked `openid-client`, not run against a live Authelia (the kit's
  Authelia config is validated by the kit tests, and a flow against Authelia 4.39.22 was run live; whether implicit consent issues a
  refresh token for `offline_access` was run live since: with `offline_access` Authelia always shows consent and never remembers it, so the chat asks for it once per browser and settles it with a cookie; the ordinary sign-in uses pre-configured consent, whose first save answers `server_error` once, which the callback retries); a per-schedule tool allow-list is the way to
  let chosen tools run unattended if that is ever wanted.
- Specified, not built: `PROTOCOL.md` §9's file search, watching and writing
  (section 6 above).
- Pystino's own open items are listed at the end of its `AGENTS.md`.

## 8. How the owner likes to work

- Plain, short reports: what changed, what was verified (with numbers), what
  is left. No hedging, no filler.
- For a choice, give two to four options and a recommendation; for UI, show
  screenshots (desktop and phone) before building when the look is the
  question.
- Releases are small and frequent, each with a GitHub release, and the owner
  upgrades with `get-kit.sh --upgrade` and `docker compose pull`.
- The owner reads the docs site: keep `docs/` accurate in the same change.
