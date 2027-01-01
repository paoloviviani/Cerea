# galopin

galopin — Torinese for a clerk or handyman — is the Cerea machine agent: the
one binary a coding-agent machine runs so the chat's `/code` panel can drive
opencode (or any ACP agent) on it. It authenticates a person to the Pystino
gateway, wires up opencode's config, and dials **out** to Cerea over WSS —
with no relay in between and nothing capability-bearing stored in Cerea. The wire
protocol it speaks is `PROTOCOL.md`, in this same directory.

## Licensing

galopin is part of Cerea and shares its licence, the Apache License 2.0
(`LICENSE` at the repository root).

## Building

Go 1.24+, no other build dependency:

```sh
cd agent
go build -o galopin .              # this machine's OS/arch
GOOS=linux GOARCH=arm64 go build -o galopin-linux-arm64 .   # cross-compile
```

Deployments serve these binaries themselves: the Cerea image builds them
into `/app/galopin-dist` and `<base>/galopin/install.sh` installs one
(checksum-verified). See `docs/galopin.md`.

`packaging/build-dist.sh [OUT_DIR]` (default `./galopin-dist`) cross-builds
all four targets users run this on (`linux/amd64`, `linux/arm64`,
`darwin/amd64`, `darwin/arm64`) as static binaries (`CGO_ENABLED=0`), and
writes `REVISION` (the Cerea commit built from), `SHA256SUMS`, and copies in
`packaging/galopin.service` and `packaging/org.cerea.galopin.plist`.

## opencode releases

galopin drives opencode's HTTP and ACP surfaces, so an opencode release can
break it (a renamed permission, a changed event). Since 2026-11-14 that means
opencode 2 (`@opencode/cli` on npm; `opencode-ai` is the 1.x line): its server
API, plugin API and permission rules are all different from 1.x, and
`internal/backend/opencode/v2.go` is the one file that adapts them to what the
rest of galopin speaks. The migration, its breaking-change table and the choice
of 2.3.0 over 2.3.0 (2.3.0 makes every subagent a background one) are written up
in ai-stack `reports/2026-11-14-opencode-2-migration.md`. The release galopin is
built and tested against is written once, in `packaging/opencode-version`; the
binary embeds it (`Backend.Version()`), CI installs it, and the panel's
install line (`OPENCODE_VERSION` in `src/lib/codeEnrollCommand.ts`) is
checked equal to it by a spec.

`.github/workflows/opencode.yml` runs the **whole** real-opencode suite (every
`*_it_test.go`, permission tests and `TestUpgradeCanary*` included, with
`GALOPIN_OPENCODE_IT=1 GALOPIN_ACP_IT=1`):

- **`pinned`**: the pinned release. On a push to main that touches `agent/`,
  weekly, and on demand.
- **`latest`**: opencode's newest release (`npm view @opencode/cli version`),
  daily (or `version` on a manual run, to try a specific release). Does nothing when that is the pin, or
  when the release already passed against this `agent/` tree (cached). Each
  job's summary lists the version, counts and failing tests.

`latest` keeps one open issue, labelled `opencode-pipeline`:

- **`opencode <v> breaks galopin`**: the failing tests, the run link, the
  first failure's message. It is updated on each failing run, not duplicated.
  The pin stays where it is; nothing breaks for users, who install the pinned
  release. Reproduce with the command in the issue, then fix galopin (or
  decide to stay on the pin).
- **`opencode <v> passes galopin's real-opencode suite: ready to bump the
pin`**: a checklist for the next step. It closes an older "ready" issue.

To bump: `packaging/bump-opencode.sh <version>` rewrites both places and
prints the local commands to run (install that release, the full suite, the
TS spec). Review the opencode release notes too: the suite cannot see a new
behaviour it does not test. Commit; the `pinned` job re-runs on the merge.

## Installing an engine on a computer that has galopin

`galopin engine install goose|vibe` (`engine_cmd.go`) puts the pinned engine beside
the galopin binary, where `run` looks for it, with the guarantees of the served
`install.sh`: the same release, checksums and lock (compiled into the binary), built in a
private directory beside it, run once to check it, then swapped in. It does nothing when
that release is there and runs, and a failure leaves the previous copy. Vibe needs `uv`
(on `PATH`, `~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/bin` or `/usr/local/bin`);
galopin does not install it. The desktop app runs it before it enrols a goose or Vibe
pairing and before it starts one. A change to the install steps in
`src/lib/server/galopinInstall.sh` belongs here too.

## `--engine auto`

`galopin enroll --engine auto` pairs with the first installed of opencode, Vibe and goose
(`discover.go`), else opencode. `install.sh -s -- --engine auto` installs opencode only when
none of them is on the computer (`--with-opencode` installs it regardless), and its
`--upgrade` upgrades the engine the computer was paired with.

## Several agents at once

`run` starts every agent it finds (opencode, Mistral Vibe, goose) under its own config and
approval rules, and the panel offers them all; PROTOCOL.md "Several agents" has the rules.
In short: a program of yours is used only if it is that agent and recent enough, and is
never updated; each runs on Cerea's settings (your opencode sign-ins do not apply there: it
uses the gateway) or, where models outside Pystino are allowed, on your own, and keeps its
sessions in your own store either way; one that keeps
stopping or cannot list its sessions is reported rather than silently left out. With no
agent at all, galopin keeps looking while it serves the connectors. `run --backend`,
`--acp-command`, `--opencode-bin` or `--no-shim`, and running in a container, mean one
agent only.

`agents_it_test.go` runs `run` with real opencode, goose and Vibe against `internal/mockllm`:
all three are listed, each takes a turn, and each spawns onto another through a profile.
Locally: `GALOPIN_AGENTS_IT=1 go test -run ThreeAgents .` with `opencode`, `goose` and
`vibe-acp` on `PATH` (or `GALOPIN_GOOSE_BIN` and `GALOPIN_VIBE_BIN`). No CI workflow runs it.
`upgrade_it_test.go` pairs a computer with an earlier galopin and upgrades it: set
`GALOPIN_PREV_BIN` to that program, and both `*_BIN`, as well. No CI workflow runs it either.

## goose releases

`galopin enroll --engine goose` runs goose (`goose acp`) instead of opencode
(ADR 0110). The pinned release is `packaging/goose-version`, with archive
checksums in `packaging/goose-sha256` (upstream publishes none).
`.github/workflows/goose.yml` runs the goose suite (`GALOPIN_GOOSE_IT=1`, a fake
OpenAI-compatible model, no secrets) on the pinned release for changes under
`agent/` and weekly, and on goose's latest daily, keeping one issue ("breaks
galopin" or "ready to bump the pin"). Bump with `packaging/bump-goose.sh
<version>`. Locally: install that goose, then `GALOPIN_GOOSE_IT=1 GALOPIN_GOOSE_BIN=$(command -v goose) go test -run
Goose .`. `galopin setup goose --desktop` (`goose setup`) configures a user's own goose; see `docs/agent-engines.md`.

## Mistral Vibe releases

`galopin enroll --engine vibe` runs Mistral Vibe (`vibe-acp`) instead of opencode,
through the same ACP backend as goose. The pinned release is
`packaging/vibe-version`; `packaging/vibe-requirements.txt` pins it and every
dependency by sha256 (a universal lock for Python 3.12 and 3.13 on Linux and macOS,
amd64 and arm64), and `src/lib/vibeVersion.ts` carries the release and the lock's own
sha256 for the served `install.sh`. The installer needs `uv`; it builds
`galopin-vibe/venv` beside galopin with `--require-hashes --no-deps --only-binary :all:`
(no build step runs), and galopin runs `venv/bin/python -m vibe.acp.entrypoint` with
`VIBE_HOME` set to `<state dir>/vibe`, never `~/.vibe` (`vibe_engine.go`).
`.github/workflows/vibe.yml` runs the Vibe suite (`GALOPIN_VIBE_IT=1`, a fake model in
`internal/mockllm`) on changes to `agent/` and weekly. Bump with
`packaging/bump-vibe.sh <version>`. Locally: install the lock into a venv, then
`GALOPIN_VIBE_IT=1 GALOPIN_VIBE_BIN=<venv>/bin/vibe-acp go test -run Vibe .`. There is
no `galopin vibe setup` (pointing the user's own Vibe at the proxy): it would mean
writing a provider into the user's `~/.vibe/config.toml`, and is not built.

`enroll --allow-opencode-provider` ("Keep the engine's own providers") also applies to Vibe,
as it does to opencode: it adds Vibe's built-in Mistral provider and the
models Mistral offers in Vibe on the user's plan to the
generated `config.toml` (`engines/vibe/config.toml.tmpl`). Vibe's llamacpp built-in has no
default model and is not added. The models are Vibe's model catalog, asked for and cached with
Vibe's own code (`vibe_own_models.go`, `engines/vibe/list_own_models.py`, which imports private
names: re-check it on every Vibe bump). Vibe's own use of the catalog stays off
(`enable_model_catalog`): it would list a model under its plain id, which a gateway model may
have. The other providers and models of the user's own Vibe config are added too, each model as
`provider/alias`; `engines/vibe/own_key.py` gives Vibe a provider's key (as its
`credential_command`), so that the key is in neither galopin's config nor the environment of
commands. (One the user wrote out in their config, in `extra_headers`, is copied to galopin's, mode 600.) It is recorded as policy `allowEngineProviders` (on Vibe and
opencode; not sent to Cerea as such) so `run` and `models refresh` render the same file. An
opencode computer paired before it was recorded is read from galopin's own `opencode.json` (no
`enabled_providers`; `own_providers.go`), without rewriting it. Like opencode, which rebuilds
`opencode.json` from the flag on every enroll, a re-enroll without the flag turns it off.
Keeping them is enough to list and accept their models, opencode's own free models included (`policy.OutsideModelsAllowed`, which
is also what the hello reports as `allowFreeModels`): they stay non-gateway models, neither
billed nor tracked (ADR 0089, 0125, 0158). `allowed_models` lists model
names (Vibe matches the name, not the alias).

galopin has no login: the user signs in with Vibe itself (`galopin launch vibe -- --setup` runs it).
Credentials come from the OS keyring (service `ai.mistral.vibe`, `vibe/utils/keyring.py`), which Vibe reads
without putting the key in `os.environ` (checked in 3.2.9: `resolve_api_key` reads the keyring
on demand; only the `.env` loader writes `os.environ`). Since 3.2 `vibe --setup` signs in
with the Mistral account instead of an API key: that sign-in is one entry of the same keyring
(service `ai.mistral.vibe.oidc`), which on macOS and Linux the supervised Vibe finds too (an API key saved earlier
is still found). galopin passes on
no `MISTRAL_API_KEY`: `MISTRAL_` is stripped from the child's environment always
(`engines/vibe.json`). So the key is never in the environment of the commands the agent runs; a
command can still ask an unlocked keyring for it (Bash asks by default).

A Linux computer with no Secret Service, or a locked one and no screen, has no keyring to share.
Plain Vibe then keeps the account in `~/.vibe/oidc_tokens.json` and a key in `~/.vibe/.env`, and
galopin's Vibes, each with a VIBE_HOME of its own, would find neither. `vibe_signin.go` names
`engines/vibe/galopin_vibe_file_keyring.py` as their Python keyring backend. To Vibe it is still "no
keyring", so Vibe uses its own file store with its own locks, but the module points
`OIDC_TOKENS_FILE` at `~/.vibe` and reads an API key from `~/.vibe/.env` without loading it into
`os.environ`. One sign-in then serves the user's Vibe, `galopin launch vibe` and the sessions. With
a locked keyring and no screen the user's Vibe takes its locks elsewhere, so there it and galopin's
Vibes do not take turns at refreshing an account. The module takes its own two variables out of the environment as it loads. Commands
run as the user and can read the files (ADR 0158). The own models and the web search are written to
the config only when a sign-in is found: by attribute search in the Secret Service, by `security
find-generic-password` without the secret on macOS, by the files otherwise; no secret of a keyring is
read for it. Re-check all this on every Vibe bump. A missing sign-in answers `Sign in to Mistral to continue.` or `Your Mistral sign-in has
expired` (JSON-RPC -32000), which `vibeErrorHint` (set only with the flag on) turns into a pointer to `galopin launch vibe -- --setup` followed by a restart of `galopin run`: Vibe caches a keyring
miss for the life of its process (`get_api_key_from_keyring`), so a running vibe-acp keeps
answering that after the sign-in, and keeps using a rotated or signed-out key until
restarted.
Vibe may also record a sign-in method it inferred (`auth_mechanism.json`, `"source": "inferred"`) in
galopin's Vibe home, which a later `vibe --setup` (writing to `~/.vibe` only) would not change;
`galopin run` removes such a record when it starts Vibe, so Vibe decides again from the keyring.
With both an account sign-in and an API key there, it picks the account.

Vibe's own `web_search` calls Mistral's Conversations API with whatever Mistral credential it
finds, so it is on only with the engine's own providers kept and unless `policy set --no-vibe-search` turned it off
(`policy.VibeSearchAllowed`), for any model. With `enable_connectors = false` Vibe 3.2.9 answers
"never" unless `[tools.web_search] permission` is written (`effective_web_search_permission`),
so the template always writes it: `ask`, or `never` together with `disabled_tools =
["web_search"]`. Vibe also leaves the tool out when no Mistral credential resolves. `run` turns
it off in an existing `config.toml` when the policy says off, should the model refresh not run.
Vibe calls the ask a `search` (the file search kind); the ACP backend reads its
`_meta.effect_kind = web_search` and makes it a `websearch` ask with the query, so the web rule
covers it (Plan refuses it).

## Engine manifests

goose and Vibe are not Go files per engine any more: each is a manifest in
`agent/engines/<id>.json` (embedded in the binary), read by one generic engine
(`engine_manifest.go`, `engine_generic.go`) that builds the ACP backend's config. A manifest
says where the pinned binary is, the private home galopin writes, which inherited variables
are stripped, how the agent is pointed at galopin's proxy, the safe mode and the hidden modes,
and the extras the agent supports. The wiring is one of three types:

- `config-file`: templated files in a private home (`engines/<id>/*.tmpl`), as goose and Vibe use;
- `env`: variables set on the agent, as the Claude Code ACP adapter needs (the token is then in
  the agent's environment, which every command it runs inherits, so a config file is preferred);
- `none`: the agent cannot be redirected to the gateway; the engine is refused.

The list is closed: manifests are embedded, there is no user-supplied command, a binary must
have a hash-pinned release (`enginePins`), and a manifest with no always-ask mode is not
offered. A manifest that fails these rules is kept out of the offered list with the reason
(`engineRejected`); `engines/claude.json` is in that state until the adapter has a pinned,
hash-verified install. Vibe-private behaviour (trust list, effort record, AGENTS.md hand-over)
stays code, named in the manifest's `extensions`. Adding an engine is a manifest, its templates,
a pin, and a test run against a fake model. Decision record: backlog C314.

## Running

```
galopin enroll   sign in, pick a billing group, write opencode.json,
                 store the refresh credential
galopin auth     sign in again with no re-enroll ('login', alias 'refresh'),
                 change the billing group ('group'), show the state ('status')
galopin serve    the local refreshing proxy shim alone (opencode with no /code panel)
galopin run      serve, plus supervise opencode (or an ACP agent) and dial out to Cerea
galopin models   'models refresh': re-discover the gateway's models, no re-enroll
galopin browser  'setup', 'enable', 'disable', 'status': the desktop app's browser, offered to the chat
                 on this machine (see below)
galopin policy   show, or locally tighten, this machine's policy.json
galopin licenses the third-party licence notices compiled into the binary
```

```sh
export GATEWAY_BASE_URL=https://cerea.example.org   # the kit: your PUBLIC_ORIGIN
export CEREA_BASE_URL="$GATEWAY_BASE_URL/chat"
export OIDC_ISSUER="$GATEWAY_BASE_URL/authelia"     # bundled Authelia; else your IdP's issuer

galopin enroll --issuer "$OIDC_ISSUER" \
  --gateway "$GATEWAY_BASE_URL" --cerea "$CEREA_BASE_URL"
galopin run
```

A satellite or standalone chat on another host sets `CEREA_BASE_URL` to that
address. The chat's Pair dialog shows this command with your addresses filled
in.

`enroll` writes the opencode config to `<config-dir>/galopin/opencode.json`
(beside `credentials.json`, whatever directory you run it from) unless
`--output` says otherwise, and records that file's absolute path in
`credentials.json`. `run` reads it from there and hands it to opencode, so no
flag is needed. A machine enrolled before the path was recorded gets a warning
from `run`: re-run `enroll`, or pass `run --opencode-config PATH`. A machine
enrolled with `--engine vibe` or `goose` has no opencode.json by design; `galopin
launch opencode` builds a temporary one for the launch (removed afterwards).

### Using opencode yourself: `galopin launch opencode`

```sh
galopin launch opencode [--opencode PATH] [--port PORT] [-- opencode arguments…]
```

Starts your own interactive opencode, in the current directory, set up the way
galopin sets up the one it supervises, but **without dialing Cerea**: no
pairing, no machine link, nothing in the Agents panel. It uses

- the `opencode.json` `enroll` wrote (as `OPENCODE_CONFIG`), so the same
  gateway provider and models;
- the same local proxy, so the same refreshed credential and billing group.
  A `run` or `serve` already listening on the shim port is reused; otherwise
  galopin starts the proxy for as long as this opencode runs and stops it when
  it exits (never two on one port);
- the machine's project-config setting (a project's own setup is loaded, unless the
  computer keeps opencode's own providers and was paired before pairing loaded it), and a private
  `TMPDIR` of its own, so it never disturbs a running `galopin run`.

`launch` also looks for the tool in `~/.opencode/bin`, `~/.local/bin`,
`/opt/homebrew/bin`, `/usr/local/bin` and `~/.claude/local`, after your `PATH` (the
desktop app starts it with a short one).

Everything after `--` goes to opencode untouched, and galopin exits with
opencode's exit code; SIGINT, SIGTERM and SIGHUP are forwarded. A machine that
is not enrolled stops with "run 'galopin enroll' first". `--opencode PATH`
picks the binary (default `opencode` on PATH, then `$HOME/.opencode/bin`); one
that differs from the version galopin is tested against only draws a warning.

Provider credentials and routing selectors in your shell (`ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, the other
well-known provider keys and base URLs, `OPENCODE_PERMISSION`, `OPENCODE_MODEL`)
are removed from opencode's environment, so nothing is billed outside the
gateway by accident. Your own opencode configuration (`~/.config/opencode`,
`opencode auth`) still applies, exactly as under `run`.

**Not supervised.** galopin prints, on stderr:
`galopin: local opencode, billed to <group>; not supervised by Cerea (no
Plan/Ask/Auto, no approval model log)`. opencode is given the "everything asks"
permission floor, so every tool call asks you, in the terminal. What cannot
apply is anything that needs galopin to answer for you: the refusal of
galopin's own state and credentials, the Plan/Ask/Auto selector, the delegated
permissions and the approval model log. Treat it as opencode with the gateway wired in.
`launch` also takes `goose`, `vibe` and `claude`, wired the same way (temporary
config, your own left untouched; see `galopin launch --help` and
[the galopin page](../docs/galopin.md#galopin-launch)).

`galopin files list|add|remove|set` chooses the folders this computer shares with the
Cerea chat through the built-in `cerea-files` connector (read-only unless you add
`--write`; no delete; names starting with a dot are never visible; see PROTOCOL.md
§10.8).

Every launched tool also gets the Cerea connectors (this computer's own, and your
Cerea ones while the Resources switch is on) as one MCP server in its temporary
config, behind a per-launch secret; the tool's own approval rules apply
(convenience, not enforcement). `galopin setup TOOL` installs a short command for it,
`TOOL-galopin`; the tool's own command is never replaced (up to 0.104.0 `--default` did
that; `--remove` deletes the shim it left). `galopin setup TOOL --desktop` writes the provider into a desktop app's own config (goose) and needs the
proxy running. `galopin status` says whether galopin runs as the service, in a
terminal, as a LaunchAgent on a Mac, or in a container.

### Models

`enroll` discovers the gateway's models once and writes them into
`provider.pystino.models`. A model added to the gateway later needs no
re-enroll (which would re-ask the options and mint a new machine id):

```sh
galopin models refresh     # rewrites only provider.pystino.models
```

It signs in with the stored refresh credential, prints the ids added and
removed, and leaves every other key of the file alone. If discovery fails or
lists no chat model it changes nothing and exits non-zero. A running `run`
keeps the list it started with, so restart it. `run` also refreshes at start,
best-effort and bounded to 10 seconds (one warning line on failure, the old
list kept); `run --no-refresh-models` skips that. A machine enrolled with
`--no-discover` gets its placeholder replaced the same way.

Re-enrolling (`enroll` again, e.g. after a revocation) reuses the issuer,
gateway, Cerea origin, client id, billing group, shim port and opencode.json
path recorded in the existing `credentials.json`, so only the login is asked;
a flag you pass wins, and the group is asked only if the recorded one is no
longer billable.

Several billing groups and no `--group`: at a terminal `enroll` asks you to
pick. With `--yes`, or when stdin is not a terminal (a script, a container, an
app), it never prompts: it takes your Pystino default group, or fails listing
the group names and saying to pass `--group NAME` or set a default in the
console. A program that signs in for a user (a desktop app) can pass
`--group-choice-cmd ARG` (repeat it to build a command line): after sign-in,
`enroll` runs that command with the default group's name (empty for none) and
every group name appended as arguments, reads the chosen name from its stdout,
and fails if it fails or prints a name that is not a group. No shell is
involved, so names cannot inject anything, and the user signs in once.

### Auth

`credentials.json` is the machine's sign-in: an OIDC refresh credential that
the shim exchanges for short-lived access tokens, so opencode never sees one.
Three things go wrong with it, and `galopin auth` fixes two of them without
re-enrolling (which mints a new machine id and re-asks every option):

```sh
galopin auth status            # issuer, user, billing mode, token expiry,
                               # the shim's last verdict, revoked or not
galopin auth login             # sign in again, alias: galopin auth refresh
galopin auth group             # show the billing mode; list the billable groups
galopin auth group NAME        # bill this machine to NAME instead
galopin auth group --default   # follow your console default instead of pinning
```

- **The refresh credential was refused** (`invalid_grant` — expired, or
  revoked server-side): `galopin auth login` signs in again with the issuer,
  client id and flow the credential file already records, and rewrites only
  the token fields of that file. The machine id, billing group, gateway,
  shim port and opencode.json path stay exactly as they are, so the /code
  panel never shows the machine as a new Pending device. A machine that was
  **revoked** in the panel is refused by design — its machine id is dead at
  the other end, and only `galopin enroll` (a new machine id) brings it
  back. A running `galopin run` picks the new tokens up at its next request
  or refresh: no restart.
- **The billing group changed** (you moved teams, or want the other
  project's models): `galopin auth group NAME` re-bills this machine after
  checking NAME against the live list, then re-discovers the models, since
  the visible models depend on the group. A running `run` bills to the new
  group from its next request on; restart it for the new model list.
- **Pinned versus following your default.** By default a machine pins the
  group it was enrolled with (`group` in `credentials.json`, sent as
  `x-bill-to` on every request). With `--default-group` at enroll, or
  `galopin auth group --default` later, it instead sends **no** group and
  the gateway bills each request to your **default billing group** — the one
  set in the Pystino console's group picker. One console setting then moves
  billing and model visibility for the chat and for every machine following
  it at once; `galopin auth group NAME` pins again. Enrolling or switching
  to follow-default refuses when you have no default set in the console,
  because the gateway would refuse every request.

`galopin auth status` is read-only and answers "why are requests 401-ing"
without touching anything: it names the issuer, the user, the billing mode
(pinned group or following your default), when the access token expires,
whether the refresh credential is present, whether the shim last saw the
credential permanently refused (its `status.json` verdict), and whether the
machine is revoked.

- **The sign-in server answers "Too many requests"** (`temporarily_unavailable`,
  HTTP 429 or 5xx): the credential is fine, the server is rate-limiting. The
  shim does not retry every 30 seconds: it honours `Retry-After`, else backs
  off from 30 seconds to 10 minutes (with jitter, reset by the first success),
  logs "the sign-in server is rate-limiting; retrying in 4m", and the one
  refresh is shared by the proxy, the link and the timer, so nothing retries on
  its own. A device-code sign-in slows its polling the same way (doubling the
  interval up to a minute, `slow_down` still adding 5 s) until the code
  expires. The kit's Authelia raises the token endpoint's limits; see
  `docs/galopin.md`, "Too many requests".
- **One galopin per pairing.** `run` and `serve` (and so the systemd unit, the
  LaunchAgent, a desktop app's galopin and the container's `start`) take an exclusive lock
  on `credentials.json.running`, next to the credentials; the kernel releases
  it however the process ends. `enroll` takes it too, so it does not re-pair
  under a running agent: stop the agent first. `auth status`, `auth login` and
  `launch` do not take it. `galopin service install` restarts the service, so the old process has released the lock before the new one starts.

To keep `run` up (start at login, restart if it stops), let galopin install it:

```sh
galopin service install      # systemd user unit (Linux) or LaunchAgent (macOS)
galopin service status
galopin service restart
galopin service uninstall
galopin status               # service, terminal, LaunchAgent or container; how to stop it
```

The service is optional. It runs this binary as `galopin run`; flags after `--` go to `run`
(`galopin service install -- --backend acp --acp-command "my-agent acp"`). Run
again, it updates the service and restarts it. On Linux it prints the one
command to keep it running after logout when lingering is off
(`loginctl enable-linger "$USER"`). Containers and Windows get no service.

By hand, the files are `packaging/galopin.service` and
`packaging/org.cerea.galopin.plist`, and each says how to install it in its
header comment:

```sh
install -D -m 0644 packaging/galopin.service ~/.config/systemd/user/galopin.service
systemctl --user daemon-reload && systemctl --user enable --now galopin
loginctl enable-linger "$USER"     # keep it up while logged out
```

The unit runs `~/.local/bin/galopin run` and does not restart after exit
code 78 (the machine was revoked). After installing a new binary,
`galopin service restart`. Full flag reference, the same steps in
more detail, revocation and re-enrollment: `docs/galopin.md` at the
Cerea repository root.

## Machine powers: files and a terminal (PROTOCOL.md §9)

Two more things `/code` can do on an enrolled machine:

- **Files**, confined to each workspace: the computer's user can always browse
  and edit them from Cerea (there is no setting for it), hiding only what `--file-deny GLOB` names. The built-in secret list
  (PROTOCOL.md §9.4) applies where a model reads a file the user did not pick: shared folders,
  `@file` in a slash command and files sent to be read or transcribed. Confinement and the user's
  list cover
  **search**: `files.find` (quick open) and `files.grep` (search in files) look
  only at files git does not ignore (`git ls-files -co --exclude-standard`, or,
  outside a git work tree, a walk that reads each `.gitignore`), never at
  binary files, files over 1 MiB, symlinks or a deny-listed path, and give up
  after 5 s with what they have; and the **live refresh**: `files.watch` /
  `files.unwatch` hold leased watches (fsnotify, folders only, at most 64 paths a
  call, 16 leases and 256 folders in all) and send debounced `files.changed`
  notices. A watch ends with its 60 s lease, with the link, or with galopin; nothing
  ticks while none is held. Both show in the hello as `fileSearch` and `fileWatch`.
  **The small git panel** (`git.status`, `git.diff`, `git.stage`, `git.unstage`, `git.commit`,
  `git.branch`; hello capability `git`) runs the computer's own `git` in the workspace folder (it
  must be the top of its work tree), never a shell and never a remote.
  Stage, unstage, commit and branch create/switch are each one audit line
  (op and outcome, no path or message). A commit uses the computer's own git identity and runs the repository's hooks
  like a terminal commit (stdin closed, stopped after 120 s, output returned); a deny-listed file is left out of the status and refused everywhere.
- **What the agent may do without asking** has two parts: a per-session
  selector in the /code composer, and a fixed floor. The machine has no limits of its own (ADR 0109).
  The selector is **Plan, Ask, Allow or Auto** (on the wire `deny`, `ask`,
  `allow`, and `ask` with an `autoClasses` map for Auto). Every session starts on **Ask**, including on a machine enrolled
  before the selector existed: the agent asks before it edits, runs a command,
  fetches a page or starts a subagent; reading the project always runs. Under
  Plan every call that would change something is refused with a message
  naming the word and the way out. "Always allow" on a card is an exception
  for that command in that session only, removable in the panel. Any other
  change applies from the session's next turn. A new subagent follows its
  root's word from its first turn (galopin answers its first asks `once` when
  the word and exceptions allow, audited `by: "galopin"`). Should that ask arrive before galopin has learned who the child's parent is (after a restart, or a late event), it is held for up to 5 s while the child's record is read, then decided by the root's word (`permissions_tree.go`); a record that cannot be read leaves a card. A session whose
  stored rules still carry an earlier Plan is flagged `staleDeny` /
  `stalePolicy` and the panel says to start a new session.
  **No limits, a fixed floor.** The session's word decides: Plan refuses
  everything that would change something, Ask raises a card, **Allow never
  asks** (everything runs; only galopin's own files and the machine's own
  `--deny` are refused), and Auto runs what its fixed policy runs (Cerea
  sends the per-class map `autoClasses {class: "run"|"ask"|"rules"}` with the word,
  see [PROTOCOL.md](PROTOCOL.md) §6) and raises a card for the others, which
  Cerea routes to the approval model or to the user. The classes are labels for that
  routing and for audit: `edit`, `command`, `web`, `outside`, `secrets`,
  `agents`, `tools`, `loop`. The floor is in code and not configurable:
  galopin's **own state and configuration** (the state directory,
  `policy.json`, the credentials, the opencode config it owns) are refused
  always (one exception: a Vibe session can read the files, not the folders, in your own
  `~/.vibe/skills`); on Ask and Auto (never on Allow) a write into `.git`, a
  credential store and a repeating agent are a card (on Ask also a write to a CI
  configuration file), as is
  an outbound command that carries a secret's value or names a `.env` or
  credential file; a `.env` file's name alone is not one on Auto (Ask asks, Plan
  refuses); read-only commands always run. `policy.json` limits and the flags `--limit`,
  `--permission-max` and `--permission-rule` are **retired**: for one more
  release they are accepted and ignored with a warning, and `policy show` says
  so.
  **Local deny (advanced).** An owner who does not fully trust the Cerea server
  can refuse a class here whatever any session says: `galopin enroll ... --deny
CLASS` (repeatable; `edit`, `command`, `web`, `outside`, `secrets`, `agents`,
  `tools`), `galopin policy set --deny CLASS` and `--no-deny CLASS`. It only
  refuses, is stored locally, is never settable over the link and is shown by
  `galopin policy show`.
  The machine's **safe external directories** (`enroll --safe-dir PATH`
  repeatable, replacing the default; `--no-safe-dirs` for none) are not
  "outside": `/tmp`, the temp dir and the toolchain caches
  (`~/.cache/{go-build,pip,uv,pnpm,node-gyp}`, `~/go/pkg/mod`, `~/.npm`,
  `~/.local/share/pnpm`; never the whole `~/.cache`) — those that exist —
  never raise a card, under every word. A safe directory is one the agent may
  write into, so the list stays short, and `galopin policy set --no-safe-dir
PATH` may only remove from it.
  **Re-enrolling keeps every setting the machine has except the options you
  pass**, apart from terminals, slash-command shell, agent tools and background subagents,
  which pairing turns on. `galopin reset` returns the whole policy to the defaults (it asks to
  confirm, `--yes` skips that) and keeps the credentials and the pairing.
  `--allow-auto-accept` still does nothing.

- **Agent tools** (on once paired; `galopin policy set --no-agent-tools`): `session_list`,
  `session_read`, `session_send` and `session_spawn`, so a session's model can
  find, **read** (the other session's user and assistant text only, never its
  tool output, truncated at 4 KB a message and 32 KB an answer), message and
  start other sessions on this machine. The final message of the turn that
  takes a `session_send` comes back to the sender by itself. What happens is the **agents** class (above): on Plan every call is refused, on Ask each is a card, on Allow and Auto they run; `session_list` never asks, a spawner and the session it spawned talk freely, and with `--deny agents` none works. A target in another workspace, a send past the hop limit and a send from a task subagent raise their card on Ask and Auto; on Allow they run without a card (Allow never asks), because a card there would answer itself and a deny would end an unattended run. A spawned session
  inherits its spawner's exceptions, and its word only as Allow (an
  Allow spawner starts an Allow child, any other starts on Ask), never more. There is no
  per-session coordination grant any more: `session.grantCoordination` is a
  deprecated no-op that older Cerea versions may still call. Every read, send and spawn is a
  row in `audit.log`, never the text. See [PROTOCOL.md](PROTOCOL.md) §6.
  `session_cleanup {target, cascade?}` (ADR 0129) stops and deletes a session the
  caller started and, by default, what that session started, leaves first. It
  is irreversible, needs no card inside the caller's own spawn tree and is
  refused everywhere else (never the caller, its spawner, a sibling's spawn or a
  session another computer started); a local `--deny agents` and Plan refuse it
  too. Sessions it started on another computer are named in its answer, not
  deleted: the relay carries no delete.
- **`show_user {path, title?, note?, as?}`** (installed with the agent tools): the
  agent shows the user a file of its workspace (a page, deck, report, table,
  diagram, component, source file, drawing, image, PDF, any file; `as` picks the
  kind where the extension cannot, ADR 0150) as a card in the conversation. It names the file and
  never sends it: Cerea reads it when the user looks. Inside the workspace only
  (`os.Root`: a `..` or a symlink that leaves it, a link to a deny-listed file,
  `.git`, galopin's own files and the machine's deny list are refused); every text kind
  up to 2 MiB, images up to 8 MiB; never a card on any mode (it changes
  nothing). PROTOCOL.md "Presented files".
- **`transcribe {path, language?, model?, offset?}`** and **`extract_document {path,
pages?, model?, offset?}`** (installed with the agent tools; capability
  `gatewayTools`): send one file of the workspace to the gateway (`POST
/v1/audio/transcriptions`, `POST /v1/ocr`) with the shim's own credential, billing
  group and usage tag, and return text, at most 40 KB a call (`offset` for the
  rest). Documents 30 MB, recordings 25 MB, 10 calls a minute. The `tools` class: Plan
  refuses, Ask a card naming the file, Allow runs, Auto per its map; a `.env` or
  credential file (or a link to one) is refused on every mode. PROTOCOL.md "Gateway
  tools".
- **Schedule tools** (installed with the agent tools): `schedule_list`,
  `schedule_create`, `schedule_update`, `schedule_delete` and `schedule_again`
  let a session's model manage its owner's scheduled actions on this machine,
  through Cerea (a machine call over the link; a Cerea too old for it is named
  in the refusal). Creating one follows the session's Deny / Ask / Allow — the
  blanket Allow covers it — except from a run of a schedule that was itself
  made by a run (or where Cerea does not say), where it raises a card on Ask and
  Auto (the guard against schedules multiplying themselves); on Allow the ask
  is auto-answered once and the create runs, as every Allow call does.
  A scheduled run plans one more check of its own schedule with
  `schedule_again` (15 minutes to 30 days ahead, at most 20 in a row), and
  pauses or deletes its own schedule, with no card, even on Deny; any other
  change or delete asks on Ask and Auto (on Allow it runs, as every Allow call
  does). A local `--deny agents` refuses all of it. Audited by schedule id or
  name, never the prompt. See [PROTOCOL.md](PROTOCOL.md) §5 "Machine calls"
  and §6 "Schedule tools".
- **The delegation skill** (written with the agent tools, never without
  them): `skills/delegation/SKILL.md`, the same text for every agent (with the
  names Vibe has for the tools)
  (`internal/delegation`), in a directory galopin owns: opencode's config
  directory, Vibe's `VIBE_HOME/skills`, goose's `GOOSE_PATH_ROOT/config/skills`.
  It tells the model when to use the session tools and the schedule tools, in
  opencode `task`, what to do when its prompt
  starts with Cerea's `[Scheduled run …]` header, and how to schedule work.
  Vibe also gets `skills/cerea-tools/SKILL.md` (`internal/delegation/TOOLS.md`),
  which says what each of galopin's tools is for; a new tool must be named there.
  It must describe only what the tools do today: change it with them.
  If a `task` subagent reports its tools refused on its first turn (an
  earlier Deny stuck in the session's history — the panel says so on the
  session), it resumes it once with the same `task_id`: later turns run
  under the session's current rules.
- **Models pinned outside the gateway.** opencode merges its own global
  config into every session, so an agent file or config key there pinning a
  non-Pystino model bypasses the gateway — and breaks background results,
  which carry no model. At every start galopin scans those sources and
  reports any pin (a log warning naming file and key, an audit
  `global_config.model_pin` row, `status.json` and hello warnings for the
  device card); it never edits them. With `--allow-opencode-provider` the
  generated config has no allowlist and no pin is reported (a machine paired
  when free models could be allowed on their own keeps its `pystino` and
  `opencode` allowlist until enrolled again); see [PROTOCOL.md](PROTOCOL.md) §6.
- **A terminal**: a real, interactive shell, **on once the computer is paired** (as are
  slash commands that run shell and background subagents; `galopin policy set
--no-terminal`, `--no-command-shell` and `--no-background-subagents`
  turn each off). A terminal means exactly what it says:
  _anyone who controls your Cerea session can run commands as you on this
  machine._ There is no model and no permission rule in the way once a
  terminal is open, so treat it like handing out shell access, because
  that's what it is. `--max-terminals N` caps how many can be open at once
  (default 8). Enrolling with terminals on always prints a warning: the
  shell is outside every permission rule.

`galopin policy show` prints the current policy in plain words: that the machine
has no limits of its own, the local deny, the safe directories, and any note a
retired field owes (limits in `policy.json` that are ignored).
`galopin policy set` can locally **tighten** it without a full re-enroll —
turn the terminal off, lower `--max-terminals`, add a
local `--deny CLASS` (and `--no-deny CLASS` to lift one), remove a safe
directory with `--no-safe-dir PATH`, or add a `--file-deny` entry — but never
loosen the rest back (the exception is `--no-deny CLASS`); loosening always requires `enroll` again, since the
policy is never writable over the link (§4). `--no-files`, `--no-file-write` and
`--allow-file-write` are still accepted so that old commands run, and do nothing.

## The browser: `galopin browser`

ADR 0144. galopin runs **no browser of its own**: these commands offer the Cerea desktop app's browser
panel to the chat, as the local connector `cerea-playwright`, through Microsoft's `@playwright/mcp`.
The chat model drives it and Cerea's gate judges every call (nothing here decides an approval). Users
without the app use the Cerea browser extension, which needs no galopin.

```
galopin browser setup     --connect-file PATH: check Node (22.18+) and install the pinned @playwright/mcp
                          (npm ci from a lockfile); no browser is installed
galopin browser enable    add "cerea-playwright" to mcp.json, launched by 'galopin browser mcp-launch'
galopin browser disable   remove it (--remove-profile also deletes an older galopin's profile)
galopin browser status    installed, registered, answering
```

`setup` and `enable` need the app's connect file (given, or recorded by an earlier setup) and
otherwise say that galopin runs no browser. `--engine playwright` is accepted and does nothing; other
values fail. The entry is a stdio server on the usual local-connector path (§10 of PROTOCOL.md). See
`docs/browser-use.md`.

**Older set-ups** (`browser_retire.go`): at start and on every reload of `mcp.json`, a
`cerea-playwright` entry that is not the app's, and any `cerea-browser` entry, are removed with the
software galopin installed for them; the profiles, which hold sign-ins, stay. galopin changed: note it
for `galopin-last-changed.sh` at release.

### The Playwright ceiling (ADR 0144)

`setup` installs the exact version `internal/pwmcp/package.json` pins, with `npm ci` against the
lockfile beside it (sha512 per tarball), into `<state dir>/browser/playwright-mcp`. `mcp-launch` reads
the app's per-start endpoint and runs it with `--output-dir <state dir>/browser/playwright-out`,
`--no-webmcp` and no `--caps`. The ceiling (`allowedTools`) is `playwrightTools` in
`browser_playwright.go`: never `browser_run_code_unsafe`, `browser_network_request` or
`browser_close`. The hub allows one process (`ServerLimits`) and keeps it (`KeepAlive`); no agent
session gets it as a connector. Bumping the pin:
change `package.json`, run `npm install --package-lock-only --ignore-scripts` there, review the
diff, and run `browser_playwright_it_test.go` (`GALOPIN_PLAYWRIGHT_MCP_DIR`).

## opencode's stderr in the log

galopin keeps the last 8 KB (40 lines) of each `opencode serve` process's
stderr and writes that tail to its log, at warning level with the exit status
and the port it tried, only when opencode exits without being asked to (it
never became healthy, or it crashed). Nothing is logged while opencode runs.
Before logging, the tail is stripped of the secret values galopin gave the
process (server password, tool relay token), Authorization headers, bearer
tokens, `token=`/`password=`/`api_key=` pairs and common token shapes. If
opencode dies because its port is taken, galopin picks another port and
retries.

## Hosted environments: `galopin cloud-enroll` (ADR 0130)

A cloud environment is galopin in a gVisor container Cerea's sandbox manager runs for one user
(`Dockerfile.hosted`, the `galopin-hosted` image). Nobody can sign in there, and an identity-provider
refresh token must not be in it, so it enrols differently:

```
GALOPIN_ENROL_CODE=cenrol_… GALOPIN_CEREA_URL=http://chat:3000/chat galopin cloud-enroll
```

The code is one-time and ten minutes long, minted by Cerea for that user and that environment. The command
removes it from its own environment as soon as it reads it (so opencode and the commands it runs never inherit
it), trades it at `POST /api/v2/code/cloud/enrol` and writes `credentials.json` with Cerea's own credential
as the "refresh token" and Cerea's `/api/v2/code/cloud/token` as the "token endpoint". Everything else is the
ordinary machine: the refresh code, the shim, the link and the gateway path run unchanged against that
endpoint, which answers with short-lived access tokens. The machine id is the one Cerea named, so the machine
is already paired. Cerea's address must be https, or http inside a private network (a service name or a private
address); `--code-file` reads the code from a file, never from an argument.

The activity file (`<state>/activity`) is touched when someone acts on the machine (a prompt, a command, a
terminal, a running turn; never a listing). The sandbox manager reads its mtime to stop an idle environment.

## State directory

Credentials and every other file galopin writes on its own behalf —
`credentials.json` (carries the shim secret), `machine-id`, `policy.json`,
`revoked`, `opencode-overlay.json`, `workspaces.json`, `status.json` and
`audit.log` (terminal opens/closes and policy refusals — never keystrokes,
output, or file content: the local record Cerea itself cannot rewrite) —
live in `<config-dir>/galopin/` (`~/.config/galopin` on Linux,
`~/Library/Application Support/galopin` on macOS). So is the `opencode.json`
enroll writes by default (`opencode_config` in `credentials.json` records
where it went); opencode's own config, `~/.config/opencode/opencode.json`, is
left alone.

opencode's TMPDIR while galopin supervises it is a directory of its own,
emptied on every (re)start: opencode is a Bun binary that extracts its
native libraries (~5 MB) into TMPDIR on each start and never removes them,
which on a machine whose `/tmp` is tmpfs slowly fills RAM. It is
`$XDG_RUNTIME_DIR/galopin/opencode-tmp` when that exists, else
`galopin/opencode-tmp` in the user cache directory (`~/.cache` on Linux,
`~/Library/Caches` on macOS), and never the config directory: every shell
the agent starts inherits TMPDIR, so temporary files a command makes would
otherwise land beside the credentials. An older galopin kept it there as
`opencode-tmp/`; the first start after upgrading deletes it.

A machine enrolled before this move kept those files beside opencode's own
config, each name prefixed `pystino-` to avoid colliding with opencode's
files in that shared directory. The first `run`, `enroll` or `serve` after
upgrading migrates them into `<config-dir>/galopin/` automatically (atomic
rename, mode preserved, one line logged naming what moved) — nothing to do
by hand. An explicit `--creds`/`--state-dir` opts out of the migration, and
if both directories already have credentials the new one wins outright with
nothing overwritten.

## What stays the same

The wire protocol (`PROTOCOL.md`), the `pystino-machine.v1` WebSocket
subprotocol, the `/api/v2/code/machine` path, the `X-Pystino-Machine-*`
headers and the `opencode-enrollment` OIDC client id are all unchanged by
this move — live machines depend on them, and none of it is specific to the
old name.
