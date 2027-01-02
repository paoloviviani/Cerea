# AGENTS.md

This file guides coding agents working in this repository. It holds the rules,
commands, layout, test setup and traps. Subsystem reference lives in
[docs/dev/](docs/dev/) (internal notes, not part of the published docs site);
the index is at the end of this file. Read the page for the area you touch
before you change it.

**Start with [MAINTAINING.md](MAINTAINING.md)**: the rules that are not
negotiable (section 2), how a change is made, verified and released, the traps
that have already cost time (section 6), and the open items.

**Interface text** (labels, toasts, errors, empty states, tooltips) follows
[docs/writing.md](docs/writing.md): plain language, sentence case, and its
term list. Read it before adding or extracting any string.

**Non-negotiable, in short** (full list in MAINTAINING.md section 2): work on a
branch and merge with a merge commit (`gh pr merge --merge`), never rebase or squash; never push `WIP` to `main`; fix bugs freely
but new features are the owner's decision; report the truth (a step that did
not run is "not run"); never touch the owner's live deployment; every
first-party licence is Apache-2.0; say "users", not "people", in new UI copy.

## Overview

Cerea is a SvelteKit application that provides a chat interface for LLMs. A hard fork of huggingface/chat-ui: it no longer tracks or merges upstream, and nothing in it is kept for upstream's sake. The app speaks exclusively to OpenAI-compatible APIs via `OPENAI_BASE_URL`.

## Commands

```bash
npm run dev          # Start dev server on localhost:5173
npm run build        # Production build
npm run preview      # Preview production build
npm run check        # TypeScript validation (svelte-kit sync + svelte-check)
npm run lint         # Check formatting (Prettier) and linting (ESLint)
npm run format       # Auto-format with Prettier
npm run test         # Run all tests (Vitest)
uv run --with-requirements docs/requirements.txt mkdocs build --strict   # the docs site (docs/, not docs/source)
```

### Against a running stack

```bash
set -a; . /path/to/cerea/kit/.env; set +a      # a running stack's variables
./scripts/test_projects_live.py        # projects: context, retrieval, memory
./scripts/test_attachments_live.py     # a document attachment, extracted once
./scripts/test_nav_live.py             # the sidebar tree, and signing out for real
./scripts/test_admin_panel_live.py     # the admin surfaces, and who may see them
./scripts/test_connectors_live.py      # MCP connector OAuth, against a real provider
```

Note the trap in the attachment check, because it will be reintroduced: the
**first** turn of a conversation also generates its title, which is a second
completion and overwrites the smoke upstream's `GET /_last_request`. Any
assertion about the prompt has to run on a later turn, or it is a coin flip.

Signs in through the identity provider and drives real turns. Worth running for
anything touching the generation path, project context or the gateway
forwarder: it asserts on **the prompt that actually left the gateway**, read
from the smoke upstream's recorded request, which no unit test can see.

Two things about running the suites in a container:

- **`npm run test` is not the whole suite.** It is
  `vitest --project=server --project=ssr`, so the **`client`** project — about
  85 files in October 2026, every Svelte component test — does
  not run. It needs a real
  Chromium through Playwright, and the image's browsers must match the
  _installed_ Playwright (`package.json` pins `playwright`; a mismatched image
  reports `no tests` plus a `Serialized Error: { log: [] }`, which says nothing
  about the cause). CI's `client` job runs 3 shards in that image:

  ```bash
  docker run --rm -v $PWD:/chat -w /chat --entrypoint /bin/sh \
    mcr.microsoft.com/playwright:v1.65.0-noble \
    -c 'export HOME=/root CI=true; corepack enable; npx vitest run --project=client'
  ```

  Worth knowing because a component assertion can go stale for weeks without
  anything going red: the link this section's own dialog work replaced was
  asserted in `renderWithApp.svelte.test.ts` and stayed green through the
  change.

- **`mongodb-memory-server` needs `libcurl4`**, which `node:*-slim` does not
  carry. Without it 49 test _files_ fail to start their in-memory Mongo and
  report as failures that have nothing to do with the code.
- **A CPU without AVX needs no setup.** MongoDB 5.0+ is built for AVX and dies
  with `SIGILL` without it, so the test setup, `database.ts` and the e2e
  fixtures pick the mongod version with `mongoMemoryVersion()`
  (`src/lib/server/mongoMemoryVersion.ts`): 7.0.18, or 4.4.30 when
  `/proc/cpuinfo` has no `avx` flag. 4.4 links OpenSSL 1.1, which current
  distributions no longer ship, so `scripts/setups/legacyOpenssl.ts` fetches it
  once into `~/.cache/cerea-libssl1.1` (needs `curl` and `dpkg-deb`) and puts it
  on `LD_LIBRARY_PATH`. A plain `npx vitest run --project=server` therefore
  works on such a machine. To use a real MongoDB instead, and run the files
  serially because they then share that database and their clean-up helpers
  would wipe each other's collections, set `TEST_MONGODB_URL` (not
  `MONGODB_URL`, which the setup ignores). Each file starts by emptying every
  database named `*-test` on that server:

  ```bash
  TEST_MONGODB_URL=mongodb://127.0.0.1:27017/ npx vitest run --project=server --project=ssr --no-file-parallelism
  ```

  The knowledge specs that need Postgres (`ingestBackground`, `deleteDerived`,
  `mrl`, `reindexVectors`, `readerChoice`) skip unless `TEST_DATABASE_URL` points
  at a pgvector server whose user may create databases. CI's `check` job
  supplies one (a `pgvector/pgvector:pg18` service), so they run on every PR;
  locally, `docker run -e POSTGRES_USER=gw -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=gw -p 55442:5432 pgvector/pgvector:pg18`
  and `TEST_DATABASE_URL=postgresql://gw:pw@127.0.0.1:55442/gw`.

### End-to-end tests (Playwright)

`npx playwright test --grep @smoke` is the subset CI runs on every PR; the
whole suite is `npx playwright test --project=chromium`. Nothing is retried
(`retries: 0`) and none is known to fail: a spec that passes only on a second
try is a bug in the spec or the app, fixed at its cause. Two causes recur: an
action taken before the page hydrates (a server-rendered input or button does
nothing until then: `waitForHydration` in `tests/fixtures.ts`), and a wait
shorter than the thing it waits for (a poll's interval, a background cleanup).

`npx playwright test` builds the app, starts its own MongoDB and drives
Chromium. The `E2E_*` variables move it: `E2E_APP_PORT`, `E2E_MONGO_PORT`,
`E2E_DB_NAME`, and `E2E_APP_BASE` for the base path. SvelteKit's base path is
compiled in, so **a build is per base**: a `build/` made for one base cannot
serve another. `E2E_SKIP_BUILD=1` serves an existing `build/` as is, which
must have been built with the same `APP_BASE`; on a small machine, build once
(`npm run build`) and then run the tests with `E2E_SKIP_BUILD=1`, so the build
and the browsers do not compete for memory.

**Pull requests run the whole suite too.** `ci.yml` runs `e2e-full` (4 shards
on 4 runners, merged into one report and one `e2e-full` result) on a PR that
touches `src/`, `messages/`, `tests/`, `agent/`, `static/`, `playwright.config.ts`,
`package*.json` or the workflow itself; a docs-only or changelog-only PR keeps
only the smoke run. Nightly and `-f full=true` dispatches run it as before.
Sharding splits spec files (workers stay 1 inside a shard), so a spec must not
rely on state left by another spec. Before opening a UI PR, run
`scripts/e2e-affected.sh`: it maps `git diff origin/main...HEAD` (and the
working tree) to the specs likely to be affected, by feature words in the
changed file's name and path, plus any spec you changed, and runs them under
`flock /tmp/heavy.lock` (`LOCK_FILE=/tmp/heavy.lock.a` picks another slot,
`E2E_SKIP_BUILD=1` reuses `build/`, `--base REF` changes the diff base).
`scripts/e2e-affected.sh --list` only prints the specs. It is a heuristic: CI's
`e2e-full` is the gate.

## Verifying a change

The rules every change follows before it merges, and how a release is proven.
They exist because each one was skipped once and something shipped broken.

### Before merging

- **Merge with a merge commit** (`gh pr merge --merge`), not rebase or squash
  (MAINTAINING §2 rule 5).
- **Run what the change touches, then the gates.** `npm run check`, `npm run
lint` (or `npx prettier --check` on the files you changed), the server tests
  for the area, and the client tests for any component you changed. A change to
  shared styles (`tokens.css`, `main.css`, text sizes, spacing) touches every
  component test that measures layout: run the whole `client` project, not one
  file.
- **A new test must fail without the fix.** After writing a regression test, put
  the fix aside (copy the fixed file somewhere outside the tree, then restore
  the old version: `git restore --source=HEAD -- <the fixed file>` while the
  fix is uncommitted, `--source=<the base commit>` once it is; do not use
  `git stash`, whose stack is shared by every worktree of the clone), run the
  test, and see it fail; then copy the fixed file back. A test that passes either way proves
  nothing, and this has caught tests that stubbed the wrong layer.
- **A failure is "pre-existing" only once it fails on main too.** Before
  dismissing a failure, rebuild main without your change and run the same test
  there. Same assertion failing on both: pre-existing, say so. Only on your
  branch: yours, even when it looks unrelated. There are no known failing
  e2e specs: the whole Playwright suite passes, and a failure in it is yours
  until main shows the same one.
- **End-to-end tests run against a fresh build.** `npm run build` first,
  then `E2E_SKIP_BUILD=1`. A stale `build/` passes or fails for reasons that have
  nothing to do with the change.
- **CI runs on every push to main** (`ci.yml`: `check`, `go`, `client`,
  `e2e-smoke` and the path-gated jobs such as `documents`, `sandbox`; the whole e2e suite nightly, or `-f full=true` on a dispatch,
  and on a PR the `client` job only when it touches `src/lib/components`).
  The smoke subset is the Playwright specs tagged `@smoke` in their title:
  add the tag to a spec that guards a main path, never to a slow or timing-
  sensitive one. Push,
  then wait for it to be green before tagging. Its client job runs in CI's
  Chromium on slower hardware: timing-sensitive tests fail there first, so fix
  them at the cause (wait for the state, tap where the element really is)
  rather than raising timeouts.

### On a small box

- **Heavy runs take the lock:** `flock /tmp/heavy.lock` around builds,
  Playwright and the full test suites, so two of them never run at once. Never
  wrap a script that takes the lock itself (`kit/dev/build.sh` with
  `BUILD_LOCK` set) in another flock.
- **`mongodb-memory-server` on a CPU without AVX** runs mongod 4.4 by itself
  (see Testing above). To use a real MongoDB, set `TEST_MONGODB_URL` with
  `--no-file-parallelism`, and for e2e `E2E_MONGO_PORT`/`E2E_MONGO_URL`. Running the whole `client` project in
  one command can hit the same crash: give the Playwright container the real
  database too (`--network host -e MONGODB_URL=mongodb://localhost:<port>
-e MONGODB_DB_NAME=cerea-client-test`), or run the affected files and let CI
  run the whole project.
- **WebKit may not be installed locally.** "Executable doesn't exist" means the
  browser, not the change; run `--project=chromium` and leave WebKit to CI.
- **Root-owned leftovers** (`dist/`, `test-results/` written by a container)
  break builds with `EACCES`. Build to another `--outDir`, or give the files
  back with a throwaway container (`docker run --rm -v $PWD:/x alpine chown -R
$(id -u):$(id -g) /x`).

### Debugging a failure only a user can see

A bug that happens on a user's machine and not in CI is found by reproducing
it, not by asking for more evidence. Each rule below was skipped once, and a day
went on theories while the fix was a single line.

- **Reproduce before you ask again.** Ask for a log at most once. An empty log
  is a finding: that path is silent, so find out why in the code and make it
  log, then reproduce here.
- **Trace the whole chain before naming a cause.** Write down every hop from
  the user's action to the failure and mark each one _tested_, _read_ or
  _assumed_. Name a cause only when the hop it sits on is tested. For the
  desktop app's own browser: server switch → the page's bridge (preload origin
  and base path) → ticket → window socket → the turn's `windowId` → target
  choice → the app's runtime → bridge socket → panel.
- **An error message names a symptom, not a component.** Grep the string and
  list every place that raises it before blaming one. "The browser panel … is
  not reachable" comes from the app's own runtime and from galopin's alike.
- **Know what CI does not run.** The desktop smoke runs on Linux under Xvfb.
  Since C181 it uses a data path with a space, a server under `/chat` and the
  real renderer sandbox. The macOS app now runs the same smoke on a GitHub
  macOS runner (`smoke-macos` in `desktop.yml`): the menu-bar icon, the startup
  dialogs and closing the window. Still not covered: a real identity provider,
  a real Mac (menu-bar tint and size, login item, Dock), and Windows, which runs
  no smoke at all (its package is only file-checked). A bug only a Mac user
  sees lives in that gap: rebuild the user's conditions here (their path shapes,
  base path, sandbox, versions) before theorising.
- **Verify the user-visible result, not the layer you fixed.** One error
  can have stacked causes; fixing the one that explains the text is not the
  end (MAINTAINING §6, "Stacked causes"). Say what was and was not checked.
- **Two hypotheses that do not hold: stop.** Go back to the chain. Do not send
  the user a workaround or a release for a cause nobody has reproduced.
- **When the user says a component is not involved, treat it as a
  constraint.** Check it in the code, and do not steer them back to it.

### Running a Single Test

```bash
npx vitest run path/to/file.spec.ts        # Run specific test file
npx vitest run -t "test name"              # Run test by name
npx vitest --watch path/to/file.spec.ts    # Watch mode for single file
```

### Test Environments

Tests are split into three workspaces (configured in vite.config.ts):

- **Client tests** (`*.svelte.test.ts`): Browser environment with Playwright
- **SSR tests** (`*.ssr.test.ts`): Node environment for server-side rendering
- **Server tests** (`*.test.ts`, `*.spec.ts`): Node environment for utilities

## Architecture

### Stack

- **SvelteKit 2** with Svelte 5 (uses runes: `$state`, `$effect`, `$bindable`)
- **MongoDB** for persistence (auto-fallback to in-memory with MongoMemoryServer when `MONGODB_URL` not set)
- **TailwindCSS** for styling

### Key Directories

```
src/
├── lib/
│   ├── components/       # Svelte components (chat/, code/, mcp/, voice/, icons/)
│   ├── server/
│   │   ├── api/utils/       # Shared API helpers (auth, superjson, model/conversation resolvers)
│   │   ├── textGeneration/  # LLM streaming pipeline
│   │   ├── mcp/          # Model Context Protocol integration
│   │   ├── database.ts   # MongoDB collections
│   │   ├── models.ts     # Model registry from OPENAI_BASE_URL/models
│   │   ├── auth.ts       # OpenID Connect authentication
│   │   ├── code/         # the /code panel's server side: machine link, forwarder, schedules executor
│   │   ├── schedules/    # the kind-agnostic scheduled-actions core
│   │   ├── sharing/      # public share links (`/s/<token>`)
│   │   ├── codeDevices.ts  # pairing records, and the per-person scope on them
│   │   └── codeEnabled.ts  # the CODE_AGENTS_ENABLED gate (and files, terminal, schedules)
│   ├── types/            # TypeScript interfaces (Conversation, Message, User, Model, etc.)
│   ├── stores/           # Svelte stores for reactive state
│   └── utils/            # Helpers (tree/, marked.ts, auth.ts, etc.)
├── routes/               # SvelteKit file-based routing
│   ├── code/             # the /code Agents panel (a thin wrapper; the frame is components/code/)
│   ├── conversation/[id]/  # Chat page + streaming endpoint
│   ├── settings/         # User settings pages
│   ├── api/              # Legacy v1 API endpoints (mcp, transcribe, fetch-url)
│   └── api/v2/           # REST API endpoints (+server.ts)
```

### Text Generation Flow

1. User sends message via `POST /conversation/[id]`
2. Server validates user, fetches conversation history
3. Builds message tree structure (see `src/lib/utils/tree/`)
4. Calls LLM endpoint via OpenAI client
5. Streams response back, stores in MongoDB

Never write a conversation's `messages` array back from an earlier read: see
[docs/dev/message-writes.md](docs/dev/message-writes.md).

### Database Collections

- `conversations` - Chat sessions with nested messages; one with a `parentConversationId` is a sub-chat, in no list of chats ([docs/dev/sub-chats.md](docs/dev/sub-chats.md))
- `projects` - Groups of conversations sharing standing context
- `subChatRuns` - Work handed to sub-chats and its queue; owner-keyed, deleted with either chat ([docs/dev/sub-chats.md](docs/dev/sub-chats.md))
- `users` - User accounts (OIDC-backed)
- `agentSessionChats` - Which chat owns or last prompted each coding-agent session. A row with an owner (`startedIn`) lives as long as the chat; only a row without one expires (`expiresAt`) ([docs/dev/sidebar.md](docs/dev/sidebar.md))
- `agentSessionRemovals` - Sessions of deleted chats still to be deleted on their computers, retried until the computer confirms (given up after 24 hours of failures with it online); owner-keyed (`code/sessionRemovals.ts`)
- `messageSendClaims` - Sends over `/api/v3` by the reply id the client chose, so that a repeat is safe; TTL 30 days ([docs/dev/public-api-send.md](docs/dev/public-api-send.md))
- `waitingMessages` - Messages sent while a chat's reply runs, sent when it ends as whoever wrote them (ADR 0172, [docs/dev/public-api-send.md](docs/dev/public-api-send.md#messages-sent-while-a-reply-runs)); content goes once sent or withdrawn (10 minutes later for a withdrawal that can be repeated), the id stays 30 days
- `appSignIns`, `appSignInRequests` - Native apps signed in as a user, and their one-time consent forms and codes; hashes only, TTL (ADR 0169)
- `sessions` - Session data
- `sharedArtifacts`, `shareSettings` - Public share links to an artifact or file (`src/lib/server/sharing/`, served at `/s/<token>`; user docs in [docs/artifacts.md](docs/artifacts.md))
- Retired, never dropped: `assistants`, `reports`, `sharedConversations` (the old conversation share links). No type or index; read by raw name only so erasure, merge and conversation delete still reach old rows (`RETIRED_COLLECTIONS`, `legacyShares.ts`)
- `settings` - User preferences (including the global system prompt)
- `connectorModes` - How the deployment offers its own connectors: `off` / `on` / `locked` and `alwaysLoaded`, keyed `base:<name>` or `connector:<id>`; no row means `on` (ADR 0104)
- `connectorSwitches` - One row per person: the connectors they switched off (default-on) or on (default-off); owner-keyed (ADR 0104)
- `customModels` - A person's own custom models: a base model plus a system prompt. Owner-keyed like `settings`
- `codePairingCodes` - One-time codes, minted by the user's own signed-in Cerea, that pair a coding-agent computer with no Confirm; by hash, owner-keyed, TTL 15 minutes, worth nothing once the sign-in that asked for it ends, dropped when a computer is removed (`code/pairingCodes.ts`)
- `cloudEnvironments`, `cloudEnvTokens` - A user's hosted agent environment (one per user: machine id, hashes of the one-time code and the credential, never the secrets) and the short-lived access tokens handed to it, by hash, TTL (ADR 0130)
- `cloudRemovals` - Cloud machines still to be removed, of erased or merged accounts, failed creates and unconfirmed deletes (environment id
  and the manager's owner string only); retried until gone, never erased with an account
- `codeDevices` - Paired coding-agent machines. Pairing records
  only: name, the machine's own `machineId`, its OIDC `sub`/`iss`, one owner,
  the backends/policy/credential health it last reported. One secret: its
  last access token, sealed, kept only so that removal can ask for its sign-in to be ended
  (`code/endSignIn.ts`); a revoked machine stays as a tombstone. No agent state

## Environment Setup

Copy `.env` to `.env.local` and configure:

```env
OPENAI_BASE_URL=https://router.huggingface.co/v1
OPENAI_API_KEY=hf_***
# MONGODB_URL is optional; omit for in-memory DB persisted to ./db
```

See `.env` for full list of variables including router config, MCP servers, auth, and feature flags.

## Code Conventions

- TypeScript strict mode enabled
- ESLint: no `any`, no non-null assertions
- Prettier: tabs, 100 char width, Tailwind class sorting
- Server vs client separation via SvelteKit conventions (`+page.server.ts` vs `+page.ts`)
- The think tag never appears literally in source: import `THINK_OPEN`, `THINK_CLOSE` and the block patterns from `src/lib/utils/thinkTags.ts`. Some reasoning models emit those tags as special tokens and cannot type them, so an agent built on one corrupts a literal tag (a dropped `>`) without noticing; the literal lives only in that module, assembled from pieces, and `thinkTags.spec.ts` fails if it shows up elsewhere in non-test code under `src/`. Say "the think tag" in comments.

## Feature Development Checklist

When building new features, consider:

1. **Settings persistence**: Add new fields to `src/lib/types/Settings.ts`, update API endpoint at `src/routes/api/v2/user/settings/+server.ts`
2. **Rich dropdowns**: Use `bits-ui` (Select, DropdownMenu) instead of native elements when you need icons/images in options
3. **Scrollbars**: Use `scrollbar-custom` class for styled scrollbars
4. **Icons**: Custom icons in `#lib/components/icons/`, use Lucide (`~icons/lucide/*`) for standard icons (Carbon and Eos are gone)

## Subsystems

Each entry is the short version; the page has the full reference and the reasons.

### Models and capabilities

The gateway advertises capabilities as flat `input_modalities`, `output_modalities`
and `supported_features` on `GET /v1/models`; `models.ts` matches by membership
and also reads HuggingFace's nested shape (gateway first). The per-model switches
override the advertised default and are never gated on it. `ModelsManager`
(`/workspace?tab=models`) is the only place models are managed; there is no
per-model page and no per-model system prompt. Custom models use the id
`custom:<ObjectId>`, never leave Cerea, and are resolved to their base by
`resolveConversationModel` in every place a turn picks its model. The prompt is
composed in one function, `composeUserPrompt` (admin instructions, global,
custom model, conversation).

Full reference: [docs/dev/models.md](docs/dev/models.md).

### MCP connectors (ADR 0104)

A turn's connectors are decided on the server only: the browser sends no choice.
One resolver, `mcpLocalsFor` (`mcp/selection.ts`), builds a turn's servers; never
add a second path. Connectors load on demand through `load_tools`, appending to
the request so prompt caching holds. Tool output from outside is data
(`textGeneration/untrusted.ts`): a new built-in that returns outside content must
be added to `EXTERNAL_BUILTIN_TOOLS`. Approvals are unchanged. A connector tool's string argument may be `{"$file": "<name>"}` (optionally `"encoding": "base64"`): `textGeneration/mcp/fileReferences.ts` resolves it from the conversation's own files just before the call (also on resume), so the stored call keeps the reference; never resolve earlier. Raw bytes go to the connector unredacted by decision (ADR 0113): withheld files never resolve, nothing else is filtered; a policy check belongs in `resolveFileReferences` only. Resources → Connectors for agents holds the one connector list, with an
"apps on my computers" switch for local MCP clients ([docs/agents-panel.md](docs/agents-panel.md)).

Full reference: [docs/dev/mcp-connectors.md](docs/dev/mcp-connectors.md).

### Long chats

The chat mounts only its newest turns and draws older ones as the reader goes up,
so a message's component may not exist. Don't depend on it for anything that must
happen unseen.

Full reference: [docs/dev/long-chats.md](docs/dev/long-chats.md).

### Sub-chats (ADR 0174)

A chat with a parent is in no list, search or count of chats, and is moved and deleted with its
parent; it is archived on its own. Nothing creates one yet; `subChatRuns` is the queue that will run
their replies. A new read of `conversations` that lists or counts must leave
sub-chats out (`server/subChats/listed.ts`); in a read an index answers alone, filter in code.

Full reference: [docs/dev/sub-chats.md](docs/dev/sub-chats.md).

### Sidebar and signing out

Tree contents load when opened, never on page load; `--nav-width` is one
variable; `/chats` search is server-side, title only, with an index on
`{ userId, updatedAt, title }`. Sign-out ends the session at both ends
(`routes/logout/+server.ts`) using the stored id token; landing on the login
prompt afterwards is the proof it worked.

Full reference: [docs/dev/sidebar.md](docs/dev/sidebar.md).

### Dialogs, palettes and the look

Projects, models and connectors are pages, not dialogs; blue-600 is the single
accent. `src/styles/palettes.css` is generated by `scripts/generate-palettes.mjs`
(edit the tables there); `tokens.css` is a byte copy of Pystino's and palettes
stay Cerea-only.

Full reference: [docs/dev/ui-dialogs-palettes.md](docs/dev/ui-dialogs-palettes.md).
Tokens, scales, menus and icons (Lucide only): [docs/dev/design-tokens.md](docs/dev/design-tokens.md).

### Translations

User-visible strings come from `messages/en.json` through Paraglide, in every
converted area (`CONVERTED` in `scripts/i18n-check.mjs`; currently every screen).
`npm run i18n:check` is part of lint. New strings are messages, not literals;
`en-XA` is the pseudo-locale for spotting leftovers. The language of a request is
decided once in `hooks/handle.ts`. A new or changed string needs its Italian in
`messages/it.json` in the same PR (glossary: `docs/dev/i18n-it-glossary.md`); CI enforces it.

Full reference: [docs/dev/translations.md](docs/dev/translations.md).

### Writing UI copy

Every user-visible string (messages, server errors a user sees, galopin output, user guides) is
written from the user's side: what they are doing and what they can do next, never how Cerea is
built. Implementation language leaks in easily from briefs and code; check each string for it.

- **No internals.** No storage, queues, sweeps, owner keys, collections, blob stores, caches, tags,
  ADR or issue numbers, flag names explained as such, or "the backend/server/gateway decided".
  Say what it means for the user: not "kept like chat attachments in the blob store" but "Kept until
  you delete it".
- **Know the audience.** Chat, projects, knowledge, tools and settings speak to every user: no
  gateway, Pystino, credential, enrolment or metering words unless the user acts on them. Admin
  pages and the /code panel speak to administrators and developers: name the things they configure
  (the gateway, a machine, a credential, a CLI flag they type), still not internal mechanisms.
- **Say "users"**, not "people", for the users of a deployment.
- **No hint that repeats its control.** `[Add a reference]` needs no sentence saying "Add a
  reference". A disabled button keeps its action label; say why it is disabled beside it only when
  that is not obvious.
- **Plain words.** Literal verbs and nouns; no marketing voice (supercharge, seamless, unlock).
- **Help where it is needed.** The UI is deliberately quiet, not bare: keep explanations a user
  needs to decide (a cost, a risk, what happens next), rewritten in their terms, rather than
  deleting them.
- **Badges for states that matter.** A status label or badge marks a non-default or changing state
  (offline, failed, syncing, waiting for you); animation means work in progress.

Every UI brief and review checks new and changed strings against this list.

### Projects, knowledge bases and attachments

The knowledge pipeline is Cerea's own: Mongo for the named things, a chat-owned
Postgres with pgvector (`CHAT_PG_URL`) for passages and vectors, served in-process
under `/api/v2/gateway/vector_stores/...`. Sharing is decided against the viewer's
identity and shares instructions, knowledge and memory, not chats or documents;
retrieval runs with the reader's access and never fails a turn. Postgres refuses a
24-hex ObjectId as `uuid`. A document attachment is extracted once, at upload.

Full reference: [docs/dev/knowledge-projects.md](docs/dev/knowledge-projects.md).

### Skills

Built-in skills are seeded by `ensureDeploymentSeeds`; each seeded row stores the
hash it was seeded from, so an admin's edit is never overwritten. Bundled files
(`scripts/`, `references/`, `assets/`) must be text: they are inlined into the
server bundle with `?raw`. Keep `SKILL.md` lean (12k hard ceiling, `skillBudget.spec.ts`):
rare paths go to `references/` files named from one line in the body; document routing is
`DOCUMENT_ROUTING_RULE`, which skills point at and never restate.

Full reference: [docs/dev/skills.md](docs/dev/skills.md).

### The /code panel, agent sessions and the machine link

`CODE_AGENTS_ENABLED` must be exactly `"true"`. The machine link is a raw WebSocket
upgrade, not a SvelteKit route; the bearer is validated locally, never via
userinfo; the registry is in-process. The browser never reaches a machine
directly: every call goes through Cerea, and the SSE bridge is cursored on the
machine's own `epoch`/`seq`. Tool-output images are references, never bytes on the
stream. The chat drives agent sessions through the same machinery (ADR 0106).
Agents reach sessions on the user's other computers through Cerea (ADR 0121, `code/relay/`): Cerea decides from the calling session's step whether a use runs or is a card (Allow and Auto run, Ask asks) (`code/relay/policy.ts`, from Cerea's own record, never the computer's), the one-shot ticket Cerea mints is what lets a call happen, and a relay card renders from Cerea's own record, never from the asking computer's metadata. galopin lives in `agent/` (see `agent/README.md`): one instance per machine
An agent cleans up what it started with `session_cleanup` (ADR 0129, `agent/agenttools_cleanup.go`): stop a running turn, then delete, for a session in the caller's own spawn tree and what that started, leaves first, irreversible (the engines have no archive). No card inside the tree (the delegate rule of the one decision function, transitive); Plan and a local `--deny agents` refuse it; anything outside the tree is refused with no card that could approve it. The relay carries no cancel or delete, so sessions started on another computer are named in the answer (`remoteKids`), never deleted from here. It is not grantable (not in `CoordinationKeys`) and raises no approval card, so Cerea's card code never sees it; the transcript line is `coordinationCall` (`src/lib/utils/codeSessionLinks.ts`).
(`instance_lock.go`), `galopin service` to run it as a service, a multi-arch
image, and file ops (`files.upload.*`, `files.download`, `files.zip.*`) over the
link. The wire contract is `agent/PROTOCOL.md`; new ops and fields are optional and
advertised (MAINTAINING.md section 4).

**Adding a protocol field** (ADR 0165): the zod schema is the source, Go is checked against it. In this order:
(1) the schema in `src/lib/types/machineProtocol.ts` (a shape) or `machineOps.ts` (an op's `args` or `result`),
optional and advertised; (2) `npm run protocol-schema` regenerates `agent/protocol-schema/protocol.schema.json`,
which is committed (CI fails on a difference); (3) the Go struct, by hand, with the same JSON name and the same
required-or-optional (`omitempty`) as the schema; (4) a fixture in `agent/protocol-fixtures/`; (5) `cd agent && go test .`:
`TestProtocolFixturesValidateAgainstTheSchema` (fixtures validate; every schema property is carried by a fixture) and
`TestGoStructsMatchTheSchema` (property names and required sets of the registered Go structs equal the schema's)
(`agent/protocol_schema_test.go`). What is NOT checked: the schema's objects are open, and an op's `args` and the frames
galopin writes as maps (`res`, `event`, `notice`, `mcp`, `credential`, `auth`) have no Go struct, so a field added only to
the schema fails only because no fixture carries it (add one), and a field galopin reads or writes there that the schema
lacks goes unnoticed. A deliberate struct difference goes in `protoSchemaAllowed`, a property no fixture can carry in
`protoCoverageAllowed`, each with the reason. The
semantics (what an op does, order, limits, errors) stay in `agent/PROTOCOL.md`.

**Cloud environments** (ADR 0130, `src/lib/server/code/cloud/`, `sandbox/src/manager/machines.ts`): a user's
hosted galopin in a gVisor container the sandbox manager runs (class P of ADR 0115). Rules that must hold:
class P runs under `runsc` only and nothing (env, test, debug flag) may change that, in the manager, the
socket proxy or `./configure`; its only network is the egress proxy's allow-list; the container gets a
one-time code and then an environment credential, never an IdP token, password or session cookie; a
handed-out access token is accepted on the machine link only for its own machine id and user.
`CLOUD_ENVIRONMENTS` = off|local|remote with `CLOUD_MANAGER_URL`/`_TOKEN` (operator, env only; ADR 0134, `src/lib/server/sandbox/cloudConfig.ts`) is the outer switch and the chat's own manager config: cloud code never reads `sandboxSettings()`, and one manager serves either class or both (the manager's `SANDBOX_EXEC_ENABLED` and `SANDBOX_MACHINES_ENABLED`); `SANDBOX_MACHINES_ENABLED` is the manager's own switch and the chat does not read it (set without `CLOUD_ENVIRONMENTS` it only warns). The administrator's saved
`CLOUD_ENVIRONMENTS_ENABLED=false` can turn it off. The three container calls (`/api/v2/code/cloud/{enrol,token,revoke}`)
are sessionless and listed in the login wall's exemptions. The image's Chromium and Playwright are for the coding agents only; the entrypoint switches the chat's `cerea-browser` connector off (`browse` waits for the live view, #214). User docs: [docs/cloud-environments.md](docs/cloud-environments.md).

Full reference: [docs/dev/code-panel.md](docs/dev/code-panel.md).

### Scheduled actions

A kind-agnostic core (`src/lib/server/schedules/`) with one executor per kind
(`chat`, agent). The executor contract is the header of `executors.ts`. A chat run
is a chat message's own turn (`generation/startTurn.ts`, `runTurn.ts`), unattended, authenticated through the
user's background OIDC grant (`schedules/grants.ts`); permission mode is Ask or
Allow, never looser than the user's setting. The `schedule` tool only proposes;
a click on the approval card creates. Coordination between agents is the session's word and the Agents row; there are no coordination switches or grants.

Full reference: [docs/dev/schedules.md](docs/dev/schedules.md).

Background tasks (the chat's sub-agents that outlive the turn): [docs/dev/background-tasks.md](docs/dev/background-tasks.md).

### Large content as files

A text attachment, extracted document or long paste past 25% of the model's
context window reaches the model as a pointer to a sandbox file it reads with
code, not inlined (`textGeneration/utils/largeContent.ts`). The window comes from
the gateway's `context_window` and `max_input_tokens` (the smaller, or the one
that is set), read in `models.ts`.

### Document tools

`doc_outline`, `doc_read`, `doc_edit`, `doc_create`, `doc_create_from_template`
talk to the `documents/` service (`CHAT_DOCUMENTS_URL`). `doc_edit`'s operations
are generated from the service's `/v1/capabilities`; `documentsContract.spec.ts`
guards the fixture. Edits store a new version under the source's name; the
original is never touched. All of one assistant turn's writes to a file (or text
artifact) are ONE version (ADR 0135): ask `utils/turnVersions.ts`
(`versionWriteFor`), never decide "new version or update" elsewhere; messages
carry `oneVersionPerTurn`, and older ones keep their versions. Word edits are direct by default; `track_changes`
(tracked changes by "Cerea assistant") only when the user asks for suggestions.

**Which body a document takes** (ADR 0136): native by default, an Office file only for a named need. The rule
is ONE constant, `DOCUMENT_ROUTING_RULE` in `textGeneration/artifacts.ts`, carried by both artifact prompts; the
skills (`slides`, `word`, `excel`, `pdf`, `powerpoint`) point at it and must not restate it or ask the user which.
A Markdown deck is the default deck, an HTML deck only on an explicit ask. Exports of the native bodies go through
`doc_create` from `server/slides/pptxSpec.ts` (deck to pptx) and `server/tables/xlsxSpec.ts` (table to xlsx), never
through the model. The slides PDF goes through Gotenberg when `CHAT_GOTENBERG_URL` is set, from the JavaScript-free
page in `server/slides/staticPrint.ts` (that Chromium runs without JavaScript), else through the `fetch`
profile's browser. `scripts/routing-eval.ts` checks the rule against a real model, locally and on demand only.

A native document (a Markdown artifact edited in the pane) exists outside Cerea only as an export, so **the exports
must handle every feature the editor offers** (owner, C273). `server/documents/nativeExport.ts` makes the files: Word
and the fallback PDF through the service's `markdown` shorthand (math as real Word equations, pictures, task lists,
strikethrough, dividers), the print-quality PDF through Gotenberg over `markdownToHtml` (KaTeX with inlined fonts,
nothing fetched). When the editor gains a feature, add it to both paths and to the fixture
`documents/tests/data/native-document.md` (`test_native_exports.py` and `nativeExport.integration.spec.ts` export it
every way); a feature an export cannot do is named in the result's `notes`, never dropped silently. Pictures are
fetched by the exporter (a `data:` image or a reference the caller resolves), never by a converter; an address on
the web is refused. Mermaid fences are drawn by `server/documents/diagrams.ts` (the `fetch` profile's browser,
`mermaidRender.ts`, bundled Mermaid, nothing fetched) and embedded as pictures in every export; without a renderer
the fence stays a code block and `notes` says so.

Full reference: [docs/dev/document-tools.md](docs/dev/document-tools.md).

### Office editor (Euro-Office)

A connected Euro-Office Document Server (`CHAT_EURO_OFFICE_*`) is the editor of the side pane for Word, Excel and
PowerPoint files in the owner's own chats; unset, files keep their previews. `utils/officeViewer.ts` is the one
place that picks editor or preview. The server is AGPL: its own service, its own image, none of its code in this
repo (ADR 0094). One editing session is one version (`server/euroOffice/store.ts`, the rules are written in the
reference); every call to and from the server is signed and bounded, with a test each. The user and the
assistant take turns on a file (ADR 0135, amended): a document tool that reads or writes a file with an editor
open locks the user's editors into reading until the turn ends (`documents/live/turnLock.ts`, a lease so it never
sticks); new code that touches a file the user may have open goes through `loadDocument`, never around it, and
releases on every end of a turn.

Full reference: [docs/dev/euro-office.md](docs/dev/euro-office.md). Operators:
[docs/office-editor-setup.md](docs/office-editor-setup.md).

### File storage

Every stored file goes through `BlobStore` (`src/lib/server/blobs/`). Never open
a `GridFSBucket`, touch `files.files`/`files.chunks`/`codeOutputs.*`, or build an S3
client elsewhere: `blobs/seam.spec.ts` fails the build.

Full reference: [docs/dev/file-storage.md](docs/dev/file-storage.md).
Content-addressed blobs, the file registry and the transfer tickets (ADR 0152): the last section of the same page.

### A chat's files and their ids

A file is one name in one chat: its attachments and stored results. Ids are computed, not stored
(`files/fileIds.ts`), so changing how they are made changes ids clients hold.

Full reference: [docs/dev/conversation-files.md](docs/dev/conversation-files.md).

### Office previews

Optional (kit `office` profile, `CHAT_GOTENBERG_URL`). Bump `CONVERTER_VERSION`
when the Gotenberg image or its options change.

Full reference: [docs/dev/office-previews.md](docs/dev/office-previews.md).

### PDF viewer

pdf.js's own viewer components, scoped and lazy-loaded; it never changes a
file. Its traps are real (a global it reads on import, a stylesheet written for
a whole page, links that must not carry an `href`): read the page before you
touch it.

Full reference: [docs/dev/pdf-viewer.md](docs/dev/pdf-viewer.md).

### Push notifications

Web Push is off unless the VAPID keys are a pair. Payloads are thin and not
sensitive; the focus check lives in the service worker.

Full reference: [docs/dev/push-notifications.md](docs/dev/push-notifications.md).

### Browser use (ADR 0144, ADR 0116)

The chat model drives a computer's browser itself: a computer offers Microsoft's Playwright MCP as the
managed local connector `cerea-playwright` (the desktop app's panel, through `galopin browser setup` and
`enable`, or the browser extension; galopin runs no browser of its own; it shows as
"Browser · on <computer>"), and every call it makes passes Cerea's gate (`playwrightGate.ts`) before it
is sent. The gate classifies the call (`classifier.ts`), applies the rules (`policy.ts`: reads and typing
run, commits ask, the site lists, "allow on this site for this chat" in `kept.ts`) and asks through
`approvals.ts`. Nothing on the machine decides an approval. One task holds a computer's browser at a
time (`playwrightLease.ts`); downloads reach the conversation through `cerea-files`
(`playwrightDownloads.ts`). The old `browse` tool, its sub-agent loop and the `cerea-browser` runtime
are gone; their messages still render (`BrowseCard`, the `Browse` update type), and the tool name stays
reserved (`BROWSE_TOOL_NAME`).

Full reference: [docs/dev/browser-use.md](docs/dev/browser-use.md). An upload is always a commit that
asks and is never covered by a site list (draft ADR 0127).

**Desktop app (Electron):** `desktop/`. The embedded browser is driven by Playwright MCP (galopin's `mcp-launch`) through a CDP bridge in the app's main process over a Unix socket, never a debugging port. Design, decision and security rules: [docs/dev/desktop-app.md](docs/dev/desktop-app.md).

### The plan tool and sub-agents

`update_plan` persists `Conversation.plan`; `delegate` and `research` run
`runNestedAgent` on a fresh message array. A sub-agent's MCP call that needs
approval pauses the run and asks through the parent turn's card (ADR 0147): the
loop is persisted in `subAgentRuns` (`subAgentApprovals.ts`), the answer is recorded
on the run, and the turn resumes it before the model runs. A run with no turn to
park (a background task, a scheduled run) has no `spec.relay`, and
`createSubAgentApprovalGuard` refuses. Never give a sub-agent a way to open an
approval prompt without persisting its loop. The two replace-by-uuid copies for
`SubAgent` updates must stay in step.

Full reference: [docs/dev/plan-and-subagents.md](docs/dev/plan-and-subagents.md).

### The approval model's context (ADR 0156)

The decision model reads the user's own words (only messages whose stamped `origin` is `typed` or a person's
`schedule`), the run's earlier calls by source label (never tool output) and a server-computed list of where
the reviewed call's outbound targets came from. `Message.origin` and `Schedule.promptWrittenBy` are stamped by
the writing code from an explicit kind, never from a request body and never inferred later; a new place that
writes a user message or a schedule prompt must stamp them. Without a context the frame is byte-identical to
before.

Full reference: [docs/dev/reviewer-context.md](docs/dev/reviewer-context.md).

### UI screenshots

Screenshot the real app with a throwaway Playwright spec (never committed), at 1440
and 390 wide, both themes when colour changes; look at every shot yourself.

Full reference: [docs/dev/ui-screenshots.md](docs/dev/ui-screenshots.md).

### Releasing

The release proof (CI, tag, images, anonymous pull, fresh-kit test, `stable`) is
scripted by `scripts/release/release.sh X.Y.Z`; see MAINTAINING.md section 5.
A release is done only when it prints `released vX.Y.Z`.

Full reference: [docs/dev/releasing.md](docs/dev/releasing.md).

### Energy

Idle surfaces must cost nothing: poll with `visibleInterval` (stops while the tab
is hidden), prefer a stream to a poll, no infinite animation without a running
thing behind it, no sub-second ticker in galopin. Measure with the `ENERGY=1`
specs.

Full reference: [docs/dev/energy.md](docs/dev/energy.md).

### The person key (ADR 0161)

Per-user rows are keyed on the gateway person id (a string), not on Cerea's `users._id`. One
resumable migration with its own progress record rewrites what is stored at the first boot
(`PERSON_KEY_MIGRATION_ENABLED` in `identity/personKey.ts`); it is forward only, and until its record
says `done` reads match both keys. Read an owner with `ownerFilterValue` and write it with
`writeOwnerKey` or `ownedRow.ts`, never by building an `ObjectId` from it. A new per-user collection
needs an entry in `identity/personKeyPlan.ts` as well as in `userKeyedCollections.ts`; a spec fails
without it. Without a gateway nothing is re-keyed.

Full reference: [docs/dev/person-key.md](docs/dev/person-key.md).

### Event bus

Cross-process signals are doorbells over Valkey (`src/lib/server/bus/`, ADR 0160): "look now", never a payload of record. Mongo stays the record and replay source, every reader keeps a safety poll, and with `CHAT_VALKEY_URL` unset or Valkey down everything polls as before. Ring after the write (`ringTurn`, `ringLive`, the stop route), never before it.

Full reference: [docs/dev/event-bus.md](docs/dev/event-bus.md).

### Sign-in for native apps (ADR 0169)

Cerea issues its own tokens to apps (`src/lib/server/appSignIn/`): consent at `/app-sign-in`, PKCE, rotating refresh tokens. A bearer request exists only under `/api/v3/`, is never an administrator and never falls back to the cookie. Anything long-lived opened by an app closes on `onAppSignInEnded`.

Full reference: [docs/dev/app-sign-in.md](docs/dev/app-sign-in.md).

### The public API (ADR 0169)

`/api/v3`: one entry per endpoint in `src/lib/api/v3/`, routes wrapped in `apiRoute`, errors as
problem documents, and a committed OpenAPI file (`npm run api-schema`). Changes to it must stay
compatible; CI compares it with the last release's.

Full reference: [docs/dev/public-api.md](docs/dev/public-api.md). Uploads for users (tus, then
`takeUploads` at send): [docs/dev/uploads.md](docs/dev/uploads.md).

### Compaction of long chats (ADR 0171)

Near the model's context window the oldest messages are replaced, for the model only, by a summary
the same model writes (`src/lib/server/textGeneration/compaction/`). The stored history is never
rewritten: `Message.compaction` marks the boundary and `prepareMessagesWithFiles` applies it, so
anything that reads the history for the model goes through it. Only the percentage is a setting.

Full reference: [docs/dev/chat-compaction.md](docs/dev/chat-compaction.md).

### Links the chat never saw

When a turn ends, links of the answer whose address nothing in the chat accounts for are stored on the
message (`unseenLinks`) and marked on the page. A new way for text to reach the model (or a new tool
whose results are a model's words, or that show the model a picture) must be taken into account in
`server/linkCheck/`.

Full reference: [docs/dev/link-check.md](docs/dev/link-check.md).

### Configuration

Every environment variable is declared once in `src/lib/server/env/schema.ts`
(type, source, default, and for a boolean its convention: "on unless exactly
`false`" or "on only if exactly `true`"). Server code reads it as a typed value
through `appConfig` (`#lib/server/appConfig.ts`), never as `config.X === "true"`.
A spec fails if `src/` reads a variable the schema lacks. The table in
[docs/dev/configuration-keys.md](docs/dev/configuration-keys.md) is generated
from the schema (`UPDATE_ENV_TABLE=1 npx vitest run --project=server src/lib/server/env/schema.spec.ts`).

To add a key:

1. Declare it in `ENV_KEYS` (`schema.ts`) with the helper that matches its reading: `on` / `off` for a
   boolean (pick the convention the code will use), `str`, `url`, `secret`, `num`, `json`, `word` for a
   fixed set of words (set `normalise` if the site trims or lowercases), or `rawFlag` when its own module
   parses the value (it is then carried as the raw string and never compared exactly). Give `defaultText`
   when unset means something other than empty. Use `only("env", ...)` for a key a database row must
   never change.
2. Read it as `appConfig.X`. Keys read only through the saved row (`savedOnly`) are not on `appConfig`;
   use `config.getSaved`.
3. If `.env` ships the key, give it a value the schema accepts: a spec parses `.env` against the schema.
4. Regenerate the table with the command above and commit it.

`baseline.before.json` is a historical record of the inventory before the schema existed: do not edit it,
and a key added later needs no entry there.
