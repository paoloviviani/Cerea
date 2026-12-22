# Agent computers: reference

!!! info "For users using the Agents panel"

    Everything about driving a paired computer and about galopin itself, in
    depth. New here? Start with [Agent computers](agent-machines.md), which pairs a
    computer in three steps. The operator's side of the same feature is
    [The `/code` panel](code-panel.md).

This page is the reference for the Agents panel and for `galopin`, the binary
that runs on your computer. It is organised so you can jump to what you need:

| You want to know…                                                | Section                                                                             |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| what a computer will and will not allow, and how to set that     | [Pairing options and the computer policy](#pairing-options-and-the-computer-policy) |
| what Plan, Ask and Allow do, and what the approval card offers   | [Permissions](#permissions)                                                         |
| how the panel's parts work                                       | [The panel in detail](#the-panel-in-detail)                                         |
| how a session hands work to other sessions, profiles, committees | [Delegating work](#delegating-work)                                                 |
| timetables                                                       | [Scheduled actions](#scheduled-actions)                                             |
| installing, updating, keeping it running, removing               | [Installing and running galopin](#installing-and-running-galopin)                   |
| what runs where                                                  | [How it works](#how-it-works)                                                       |

## Pairing options and the computer policy

### The pairing dialog

The **Pair a computer** dialog (its heading reads **Options for this computer**) prints the command for you. It offers **every
`enroll` flag that sets what the computer will allow**, so nobody has to edit the
printed line by hand. Every control starts at `enroll`'s own default — a control
whose value equals `enroll`'s prints **no flag** — with one deliberate
exception: **Bill to my default group** starts ticked, so a computer paired
through the dialog follows your console default group unless you untick it
(`enroll` itself keeps requiring an explicit `--default-group`). The line above
updates as you change things, with paths
and globs quoted so they reach `enroll` as single arguments. (A control shown in
an amber tone is one that opens something up.)

A switch at the top chooses where the agent runs: **On this computer** (always
the one the dialog opens on) or **In a Docker container**. The second prints a
`docker run` of the galopin image instead of the install, enroll and run line,
with **exactly the same flags** after `start` (see
[Running galopin in a container](#running-galopin-in-a-container)). In that mode
the dialog adds a **Computer name** and **Keep the pairing across restarts**, and
leaves out what a container does not need: the download links, **Install
opencode** and the goose and Mistral Vibe engines (the engine is always opencode). Every other
option, and the list of computers waiting for confirmation, work the same.

**Common options**, at the top:

| Control                                        | What it adds to the printed command                                                                                                                                                                                                                                                                | Default | Use it when                                                                                                                |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| **Use a project's own opencode setup** (amber) | `--allow-project-config`                                                                                                                                                                                                                                                                           | off     | the computer opens repositories you trust, and you want their own opencode setup to load                                   |
| **Install opencode**                           | the served installer fetches the opencode release galopin is tested against (2.4.4) from opencode's GitHub releases and checks its sha256 against the one recorded in the Cerea repository before installing it into `~/.opencode/bin` (`install.sh \| sh -s -- --with-opencode`), before `enroll` | off     | the computer is fresh and does not have opencode (the agent runs it as its coding engine); leave it off if it is installed |

**The computer has no limits of its own** (ADR 0109). What a session may do is its Plan · Ask · Allow · Auto word in the composer (and, for Auto, the rows in Resources → Agents; with no decision model the Reviewer choice is disabled and the sheet says "Auto: no reviewer decision model defined, falling back to Ask"), plus a fixed floor in galopin. The dialog prints no limit flag; `enroll` still accepts the retired `--limit`, `--permission-max` and `--permission-rule` for one more release, ignores them and warns.

**Advanced**, collapsed until opened (its summary counts what you changed, and
the printed line carries every changed value whether it is open or not):

| Control                                                                             | What it adds                                                          | Default                    | What it does                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Bill to my default group**                                                        | `--default-group`                                                     | ticked                     | bills to the group the Pystino console's group picker sets, instead of pinning one group for this computer; untick to pin the group a plain enroll would pick. Change the mode later with `galopin auth group`                                                                 |
| **Terminals** (amber)                                                               | unticked: `--no-terminal`; a number other than 8: `--max-terminals N` | on; at most 8 open at once | the panel may open a real shell on this computer: anyone who controls your Cerea session can run commands as you, with no model and no permission rule in the way                                                                                                              |
| **Slash commands that run shell** (amber)                                           | unticked: `--no-command-shell`                                        | on                         | a slash command whose template runs a shell snippet may run it, before any permission is asked; plain slash commands work either way                                                                                                                                           |
| **Background subagents**                                                            | unticked: `--no-background-subagents`                                 | on                         | a task can keep running after its parent turn ends                                                                                                                                                                                                                             |
| **No agent tools**                                                                  | `--no-agent-tools`                                                    | installed                  | installs none of the agent tools (`session_*` and `schedule_*`), so sessions cannot start or message each other, and agents cannot make schedules                                                                                                                              |
| **Local deny** (not in the dialog)                                                  | `--deny CLASS`, repeatable (advanced, by hand)                        | none                       | refuses a class (`edit`, `command`, `web`, `outside`, `secrets`, `agents`, `tools`) on this computer whatever any session says; for an owner who does not fully trust the Cerea server                                                                                         |
| **Coding engine**                                                                   | `--engine goose` or `--engine vibe` (opencode adds no flag)           | opencode                   | the computer runs goose or Mistral Vibe instead of opencode (see [The goose engine](#the-goose-engine), [The Mistral Vibe engine](#the-mistral-vibe-engine)); in the dialog it is under Advanced                                                                               |
| **Allow free models**                                                               | `--allow-free-models`                                                 | the gateway's models only  | models from providers other than the gateway's may be listed and used                                                                                                                                                                                                          |
| **Keep opencode's own providers** (**Keep Vibe's own providers** with Mistral Vibe) | `--allow-opencode-provider`                                           | gateway only               | the engine's built-in providers stay enabled next to the gateway's: opencode's, or Vibe's Mistral provider and its two models (see [Vibe's own Mistral provider](#vibes-own-mistral-provider-opt-in)). Independent of Allow free models; Cerea lists the models only with both |
| **Workspace folders** (a list)                                                      | `--workspace-root PATH`, one per entry                                | anywhere                   | workspaces may only be created under these folders                                                                                                                                                                                                                             |
| **No file explorer**                                                                | `--no-files`                                                          | read-only browsing         | keeps the explorer out of the computer's files                                                                                                                                                                                                                                 |
| **Edit files from Cerea**                                                           | `--no-file-write` (unticked)                                          | ticked: editor on          | the file browser can open and save text files on a computer. Unticking prints `--no-file-write`; `--allow-file-write` is accepted and does nothing (the default). See [Saving files](#saving-files)                                                                            |
| **Hide files** (a list)                                                             | `--file-deny GLOB`, one per entry                                     | the built-in secret list   | the explorer also redacts files matching these globs                                                                                                                                                                                                                           |
| **Drop the built-in secret list** (amber)                                           | `--no-default-file-deny`                                              | the secret list stays      | stops redacting private keys and credential files, and lets a command's `@file` reference read `.env` files, keeping only your globs                                                                                                                                           |

Reading secret files, work outside the project folder and shell commands are not computer settings any more: a session on Allow runs them (a call to your other computers excepted), on Ask each is a card, and on Auto the user's per-class rows decide. Credential paths, writes into `.git` and CI files and a repeating agent are a card on Ask and Auto and are refused on Plan; on Allow they run, because Allow never asks (see [Permission classes](#permission-classes)).

Connection plumbing (`--issuer`, `--gateway`, `--cerea`, `--client-id`,
`--creds`, `--output`, `--device`, `--device-endpoint`, `--loopback`, `--group`, `--shim-port`,
`--no-discover`, `--yes`) is not offered: the dialog fills in what it knows, and the
rest you add yourself if you need it.

The command is chained with `&&`, so a failed step never runs the next one: the
installer, then (if checked) opencode's installer, then `enroll`, then `run`,
one step per line and one `enroll` flag per line; it pastes into a shell as
is. It calls the binary by its installed path, `~/.local/bin/galopin`, rather
than a bare `galopin`, because on a fresh computer `~/.local/bin` is not yet on
the shell's `PATH` (if you set `GALOPIN_INSTALL_DIR` for the installer, edit
the path to match). The
dialog also lists the binaries and `SHA256SUMS` for a manual download, and the
computers waiting for confirmation.

Nothing here lets a session do "anything": what a session may do is the
**Plan / Ask / Allow / Auto selector** in its composer, inside the fixed floor and any
local deny (see [Permissions](#permissions)).

### The computer policy

These are the computer's own vetoes. They are fixed at enroll time, stored in
the computer's `policy.json`, and **the chat can never loosen them over the
link**: whatever the panel sends, the computer refuses what its policy denies.
`galopin policy show` prints what a computer currently allows. `galopin policy
set` can only **tighten**; loosening anything needs a new `enroll`.

| Policy                           | Enroll flag                                                                                                     | Default                                                                                                                                                                                | What it decides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Tighten later                                         |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **Files**                        | `--no-files`, `--file-deny GLOB`, `--no-default-file-deny`                                                      | read-only browsing, secrets redacted                                                                                                                                                   | Whether the `/code` explorer may browse a workspace, and which files it redacts (see [What the file explorer may see](#what-the-file-explorer-may-see)). Off: no explorer at all                                                                                                                                                                                                                                                                                                                  | `policy set --no-files`, `--file-deny GLOB`           |
| **File writes**                  | `--no-file-write` turns it off                                                                                  | **allowed**                                                                                                                                                                            | Whether the `/code` editor may save text files (see [Saving files](#saving-files)). A veto pair, like the terminal: the deployment's `CODE_FILE_WRITE_ENABLED` must not be `false` (it is on by default), and this computer must allow it. Files on the deny list are never written                                                                                                                                                                                                               | `policy set --no-file-write`                          |
| **Terminals**                    | `--no-terminal`, `--max-terminals N`                                                                            | allowed; at most 8 open at once                                                                                                                                                        | Whether the panel may open a real shell on the computer. A veto pair: the deployment must also set `CODE_TERMINAL_ENABLED=true` (see [The terminal](#the-terminal))                                                                                                                                                                                                                                                                                                                               | `policy set --no-terminal`, a lower `--max-terminals` |
| **Permission limits** (retired)  | `--limit`, `--permission-max`, `--permission-rule` (accepted and ignored, with a warning, for one more release) | none                                                                                                                                                                                   | ADR 0109: there are no computer limits; `policy.json`'s `limits`, `max` and `rules` are read, ignored and dropped at the next write; `policy show` says so                                                                                                                                                                                                                                                                                                                                        |
| **Local deny**                   | `--deny CLASS` (repeatable); `policy set --deny CLASS` / `--no-deny CLASS`                                      | none                                                                                                                                                                                   | Refuse-only, advanced: a class the computer refuses whatever the session's word (see [Permission classes](#permission-classes)); stored locally, never settable over the link                                                                                                                                                                                                                                                                                                                     |
| **Safe directories**             | `--safe-dir PATH` (repeatable, replaces the default), `--no-safe-dirs`                                          | `/tmp`, the temp dir, the toolchain caches (`~/.cache/{go-build,pip,uv,pnpm,node-gyp}`, `~/go/pkg/mod`, `~/.npm`, `~/.local/share/pnpm`), never the whole `~/.cache`, those that exist | Directories outside the workspace whose contents **never ask**, for any session under any setting, subagents included (see [Permissions](#permissions)). A safe directory is one the agent may write into — external_directory does not separate read from write, so a poisoned build cache is the residual risk, which is why the list stays short and never names the home folder itself, a config directory or a credential store. The ceiling key `external_directory` still caps every entry | `policy set --no-safe-dir PATH` (removal only)        |
| **Agent tools**                  | `--no-agent-tools`                                                                                              | installed                                                                                                                                                                              | Whether galopin installs `session_list`, `session_read`, `session_spawn` and `session_send`, and the schedule tools (`schedule_list`, `schedule_create`, `schedule_update`, `schedule_delete`), into the backend (see [Sessions that talk to sessions](#sessions-that-talk-to-sessions)). Denied: no tool at all                                                                                                                                                                                  | `policy set --no-agent-tools`                         |
| **Relayed coordination**         | `policy set --no-relayed-coordination`                                                                          | allowed                                                                                                                                                                                | Whether other computers of the same user may list, read, message and start sessions on this one through Cerea (see [Sessions on other computers](#sessions-on-other-computers)). Denied: every such request is refused, and this computer makes none. `--no-agent-tools` implies it                                                                                                                                                                                                               | `policy set --no-relayed-coordination`                |
| **Slash-command shell**          | `--no-command-shell`                                                                                            | allowed                                                                                                                                                                                | Whether a slash command's template may run its shell snippets. While denied, a command that expands shell, or whose shell behaviour is unknown (MCP prompts, ACP commands), is refused (see [Slash commands](#slash-commands))                                                                                                                                                                                                                                                                    | `policy set --no-command-shell`                       |
| **A repo's own opencode config** | `--allow-project-config`                                                                                        | ignored                                                                                                                                                                                | Whether opencode loads the config a workspace's repository carries. Ignored by default (see [A repo's own opencode config](#a-repos-own-opencode-config))                                                                                                                                                                                                                                                                                                                                         | `policy set --no-project-config`                      |
| **Background subagents**         | `--no-background-subagents`                                                                                     | allowed                                                                                                                                                                                | Whether the machine has the subagent tool. opencode 2 runs every subagent in the background, so while denied the tool is denied outright; when allowed, a child keeps running after its parent turn ends and its result returns as a synthetic message the panel shows (see [Subagents](#subagents))                                                                                                                                                                                              | `policy set --no-background-subagents`                |
| **Models from elsewhere**        | `--allow-free-models`                                                                                           | denied: the gateway's models only                                                                                                                                                      | Whether the model list may include providers other than the gateway's. By default only `pystino/*` models are listed and accepted, so spend always lands in the account the computer enrolled under. Cerea filters as well, and answers 403 to a disallowed model                                                                                                                                                                                                                                 | re-enroll                                             |
| **opencode's own providers**     | `--allow-opencode-provider`                                                                                     | denied                                                                                                                                                                                 | Whether opencode's built-in providers stay enabled next to the gateway's. Off, the written `opencode.json` carries `enabled_providers: ["pystino"]` (in that file, not in `policy.json`)                                                                                                                                                                                                                                                                                                          | re-enroll                                             |
| **Workspace roots**              | `--workspace-root PATH` (repeatable)                                                                            | unrestricted                                                                                                                                                                           | Workspaces may only be created under these paths; anything outside is refused                                                                                                                                                                                                                                                                                                                                                                                                                     | re-enroll                                             |

Other enroll flags: `--device` or `--loopback` to force a sign-in flow,
`--group NAME` to preselect the billing group or `--default-group` to bill to
your console default instead of pinning one, `--output PATH` for where the
opencode config goes (default `<config-dir>/galopin/opencode.json`), and `--yes` to overwrite without asking.

`run` drives opencode by default (it supervises `opencode serve`). `run
--backend acp --acp-command "<agent>"` drives any ACP agent instead:
`opencode acp`, Gemini CLI, Claude Code or Codex through their ACP adapters,
Pi through `pi-acp`. An ACP backend reports fewer capabilities (no subagents,
revert or steering), and the chat panel hides those controls. The Changes pane
works for either backend, because the agent reads it from git.

#### Running Claude Code over ACP

Claude Code speaks ACP through Zed's adapter, `claude-agent-acp` (npm
`@agentclientprotocol/claude-agent-acp`). Install it on the computer, sign in to
Claude Code there the usual way, and run:

```
galopin run --backend acp --acp-command "claude-agent-acp"
```

The agent starts with galopin's own environment (galopin passes it through
unchanged), so to run it against a gateway instead of a Claude login set these
for the galopin process (a service unit's `Environment=`, or your shell):

```
ANTHROPIC_BASE_URL=https://your-gateway.example   # the origin: Claude Code adds /v1/messages
ANTHROPIC_AUTH_TOKEN=<token for that gateway>
ANTHROPIC_MODEL=<model id the gateway serves>
```

What the panel shows, each only when the agent advertises it in `initialize`:

- **Existing sessions.** Sessions already in that workspace, including ones
  started in the Claude Code terminal, are listed (`session/list`, paged) and
  open with their history (`session/load`; `session/resume` when only that is
  offered, which opens with no history). A large session is read once and served
  to the panel in pages, newest first, older pages loading as you scroll. Deleting
  one removes it from the agent's list when the agent supports `session/delete`.
- **Mode and model** selectors, from the agent's session config options.
- **Context meter and cost**, from the agent's usage updates; **plans** as the
  todo list; **tool calls** with their file locations and edits.
- **Attachments:** images when the agent takes images, other files when it
  accepts embedded context; anything else is named in a note to the agent.
- **"Always allow"** is galopin's own exception on the session, as with opencode;
  the agent is answered once, so nothing is remembered in Claude Code's own
  settings.

### The goose engine

A computer can run **goose** instead of opencode. opencode stays the default.
Choose it when you pair: `galopin enroll --engine goose` (the Pair dialog's
**Coding engine**, under Advanced, prints the flag). The choice is kept in the
computer's config; a re-enroll keeps it unless you pass `--engine` again, and
`run` follows it. The install line fetches goose's release binary, pinned to the
version galopin is tested against and checked against a checksum recorded in the
repository, when the engine is goose. `galopin engine install goose` installs the same
release beside the galopin binary on a computer that already has galopin, and does
nothing when it is already there; the desktop app runs it for you.

What galopin sets up for goose:

- **Its own configuration.** goose runs with a config under galopin's config
  directory, never your `~/.config/goose`. The provider is galopin's local proxy,
  so the models and the billing are the gateway's; the model list comes from the
  discovery `enroll` does (`galopin models refresh` and every `run` start update it).
  Keyring and telemetry are off, and provider credentials in galopin's environment
  are not passed on.
- **Every tool call asks.** goose runs in its `approve` mode, and galopin re-checks
  it after every mode change and when a session loads. goose's `auto` (and any mode
  that skips the ask) is not offered in Cerea. Plan, Ask, Allow, Auto and the
  fixed floor apply exactly as they do on opencode.
- **Your normal goose session store.** Sessions are filed where goose Desktop and
  the goose editor extension read them, marked as galopin's, so you see them there.
  Use one driver at a time: a turn you drive in goose Desktop bypasses Cerea's
  rules and its review log.

What differs from opencode: no subagent cards (goose has none over its protocol), no steering (a message sent mid-turn waits, shown above the composer, and is sent when the turn ends), the same `ask_user` question tool as Vibe (goose asks permission before calling it, as for every tool),
and compaction is goose's own `/compact`, run as a turn (its answer appears in the
transcript). Usage works: goose reports none over its protocol, so galopin reads
each model call's token counts off its own proxy and feeds the context meter and
the session's usage the same way it does for opencode. The context window comes
from the gateway's model list (`galopin models refresh`), so the meter shows the
share used. Only the session's own turns move the meter: a side call goose makes (a title) does not, though the gateway's cost counts it. After `/compact` the meter updates at the next turn. Cost is the gateway's, per session, as for opencode. Changes, history,
model choice, connectors and the task list work as they do elsewhere.

The goose that runs is the pinned copy the install line puts in
`galopin-goose/` beside the galopin binary. A goose on your PATH is never used.
To run another one anyway (a build you are testing), set `GALOPIN_GOOSE_BIN`;
`run` then logs a warning at every start.

Sessions cannot reach your own goose's settings: `~/.config/goose` and
`~/.local/share/goose` (and the XDG, `GOOSE_PATH_ROOT` and macOS forms) are
protected like galopin's own files, and reading them is a secrets request. Links are followed: a settings folder linked into a workspace is still protected.

### The Mistral Vibe engine

A computer can run **Mistral Vibe** instead of opencode (`galopin enroll --engine vibe`;
the Pair dialog's **Coding engine**, under Advanced, offers **Mistral Vibe** and prints
the flag). The choice is kept like goose's: a re-enroll keeps it, `run` follows it.
The install line (`install.sh | sh -s -- --engine vibe`) needs [uv](https://docs.astral.sh/uv/)
and builds the pinned Vibe release into `galopin-vibe/venv` beside the galopin binary,
from a lock that pins every package by hash and takes prebuilt wheels only, so no
package's build scripts run. A Vibe you installed yourself (`uv tool`, `pipx`) is never
used and never touched. `galopin engine install vibe` installs the same release, from the
lock built into galopin, on a computer that already has galopin (it also needs uv), and
does nothing when it is already there. A failed install leaves the previous copy as it
was. To run another one anyway, set `GALOPIN_VIBE_BIN` to its
`vibe-acp`, and `run` then logs a warning at every start. The Docker image does not
carry Vibe, so the engine is not offered in the Docker pairing.

What galopin sets up for Vibe:

- **Its own Vibe home.** Vibe runs with `VIBE_HOME` set to a `vibe/` directory beside the
  computer's credentials, never your `~/.vibe`. Its `config.toml` has one provider,
  galopin's local proxy, with the proxy's secret as a header in that file (not in the
  environment, which every command Vibe starts inherits), so the models and the billing are
  the gateway's, and the token the proxy refreshes is the one used. The model list is the
  gateway's chat models (`galopin models refresh` and every `run` start update it); Vibe's
  own Mistral models are not selectable, so nothing can go around the gateway, unless the
  computer kept [Vibe's own provider](#vibes-own-mistral-provider-opt-in). Telemetry,
  update checks, connectors and the model catalogue are off, and `VIBE_*` and provider
  keys in galopin's environment are not passed on.
- **Every tool call asks, and what holds the floor is spelled out.** Vibe runs in its `ask`
  mode and galopin puts a session back in it after any mode change and on load;
  `accept-edits`, `auto-approve` and `smart-approve` are not offered in Cerea, and Vibe's
  own `enable_auto_approve` is off. Plan, Ask, Allow, Auto and the fixed floor apply as on
  opencode, with these parts:
  - _galopin decides_ every ask Vibe raises: protected paths (galopin's own state, `~/.vibe`
    and `VIBE_HOME`, credential stores, `.env`), the secrets rules, the machine's deny list,
    the command and path classes. Vibe's asks name only a call id; galopin completes each
    from the call's own announcement, so the class and the path are the real ones.
  - _Vibe's config makes sure it asks._ Shell commands, file reads, edits, writes and web
    fetches all ask: Vibe's built-in "read-only commands run unasked" list is emptied
    (`find` stays on it, and Vibe itself refuses `find -exec` and `-delete`), and file reads
    ask although Vibe would allow them inside the workspace. A path outside the workspace
    asks (`outside_workdir = "ask"`) instead of being refused where galopin cannot see it.
  - _A repository's own `.vibe/` is never loaded._ Vibe loads a project's `.vibe/config.toml`
    (and its `AGENTS.md` and project skills) only for a trusted folder; galopin keeps the
    trust list empty and rewrites it empty at every start, and answers no trust question, so
    a cloned repository cannot loosen the floor. A project's `AGENTS.md` is read by galopin
    instead, not by Vibe (next point).
  - _A workspace's `AGENTS.md` is passed on by galopin._ When the machine allows project
    config (`enroll --allow-project-config`, the same gate as opencode's own `AGENTS.md`;
    denied by default), galopin reads the workspace's `AGENTS.md` (falling back to
    `CLAUDE.md`, opencode's order; every such file between the workspace and the repository
    root, outermost first; regular files only, never a symlink or a protected path; cut at
    32 KiB) and gives it to each session as instructions: ACP has no field for them, so
    galopin writes the text to the one place Vibe reads for every session, `AGENTS.md` in
    its own Vibe home, right before a session opens or reloads, and removes it again as soon
    as that call returns (so Vibe's `/reload`, which would re-read it, is neither offered
    nor run). The text is handed over labelled as repository content, not the user's own
    instructions, and read without following a symlink. The text is read when the session opens: a later edit reaches the
    next session, or a reopened one.
  - _What galopin cannot see._ A tool Vibe allows by itself never asks: its internal task
    list, skills, scratchpad, scheduled prompts and goals. They do not reach files or the
    shell without a tool call that asks. Vibe's session "always allow" is never chosen:
    galopin answers each ask once, and an "always" from a user is galopin's own exception.
- **Thinking effort.** For a model the gateway marks as reasoning, Cerea's effort selector
  offers low, medium and high (as for opencode). galopin sets Vibe's per-session `thinking`
  option, which Vibe sends as the request's `reasoning_effort`; no choice means no
  `reasoning_effort` at all. Vibe remembers the last level set for a model and starts the
  next session on it, so galopin puts a new or reopened session back on the default, and
  keeps a chosen level across a model change when the new model offers it. A chosen effort
  lives in galopin's memory: after a restart of galopin the session is on the default.
- **Questions.** galopin's `ask_user` tool is offered to Vibe with the other galopin tools
  (Vibe takes an HTTP MCP server in `session/new` although its `initialize` does not say so,
  so galopin enables it for Vibe). The model reaches it the way Vibe reaches every MCP tool,
  from a `run_typescript` program (`tools.mcp_galopin.ask_user`, found with
  `search_tool_functions`). It raises the same question card opencode's own question tool
  does; the answer goes back to the model as the tool's result. Asking the person changes nothing, so galopin lets the call through in every mode,
  Plan included: an engine's own permission ask for it is answered at once, but only when the
  ACP backend itself tags it (the session holds galopin's own MCP endpoint, the call is the
  catch-all kind with no command or path, and its name is exactly the one the engine gives
  the tool). The floor, the machine's deny list and a secret in the arguments are decided
  first and stand. opencode never gets this exemption (it has no galopin `ask_user`, and a
  repository's own MCP server cannot claim it); the other
  galopin tools keep the engine's ask and then galopin's own gates. A question waits 270 s
  (below Vibe's 300 s tool timeout), then the card is withdrawn and the model is told it
  was not answered; one question waits per session. goose gets the same tool through the
  same path.
- **Vibe's own session store.** Sessions live in the `vibe/` directory (not shared with
  your Vibe, unlike goose's), listed and reopened from Cerea, including after galopin or
  Vibe restarts. Vibe keeps a lock on a session it has open; if a reopen meets the lock of
  an agent process that is still shutting down, galopin waits for it (a few seconds)
  instead of failing.

Rollback, forks and subagents use Vibe's own ACP extensions:

- **Rollback** (`/undo`, a message's retry) is Vibe's `_rewind/to`: the session's history goes
  back to just before that message and the files the later turns changed are restored. It is
  final: Vibe has no undo, so `/redo` is not offered for Vibe (the `unrevert` capability is off).
  The confirmation dialog shows no file list (Vibe's `_rewind/preview` could supply one; not used).
- **Fork from here** on the same computer and workspace is Vibe's own `session/fork`: the new
  session starts from Vibe's copy of the history up to that answer (no chat-history file) and
  carries on from it. A fork to another computer or workspace is still the handoff with a
  chat-history attachment.
- **Subagents** show as a task card on the parent, with a child session under it (the roster and
  its timeline). Vibe cannot load a subagent's own session, so the child shows its task and, when
  Vibe reports it, the answer; it counts as running until the parent's turn ends.

What differs from opencode: no steering (a message sent while Vibe works
waits, shown above the composer with a cancel, and is sent when the turn ends; Stop drops what
waits), no undo of a rollback, subagent children without their own timeline, and the model list
shows only what the gateway offers (and, on a computer that kept Vibe's own provider, Mistral's two). Compaction is Vibe's own `/compact`, run as a turn like
goose's (it appears as a tool card in the transcript). Usage comes from Vibe itself (it reports the context
meter over its protocol), and the context window is the gateway's, with a floor of 13,334
tokens that Vibe needs. Vibe sends its session id on every model call (`x-affinity`),
which galopin's proxy reads, so the gateway's cost is metered per session as for opencode. Changes, history,
model choice, connectors and the task list work as they do elsewhere. In the Agents panel
the engine shows as **Mistral Vibe** with its mark.

Sessions cannot reach your own Vibe's settings: `~/.vibe` and `VIBE_HOME` are protected
like galopin's own files, and reading them is a secrets request.

#### Vibe's own Mistral provider (opt-in)

`galopin enroll --engine vibe --allow-opencode-provider` (in the Pair dialog: **Coding
engine** Mistral Vibe, then **Keep Vibe's own providers**) keeps Vibe's own built-in
provider next to the gateway's, the way the same flag keeps opencode's. It adds Vibe 3.1.3's
Mistral provider and its two default models, Mistral Large 4 and Mistral Medium 3.5, under
Vibe's own names, to galopin's `config.toml`. It is off by default; with it off the file is
what it was before the flag applied to Vibe except that Vibe's web search is switched off,
and the gateway's models work exactly as before. Vibe's other built-in provider (llama.cpp) has no default model and is not
added. The choice is recorded in `policy.json` (`allowEngineProviders`, shown by `galopin
policy show`) so `run` and `galopin models refresh` write the same config; opencode keeps its
own in `opencode.json` and records nothing there.

- **Independent of Allow free models, as on opencode.** The two controls do not tick each
  other. The Mistral models are not gateway models (ADR 0089, ADR 0125, ADR 0158): the deployment
  neither bills nor tracks them, so galopin and Cerea list and accept them only on a computer
  that also allows free models, and filter them out otherwise. In practice the user ticks both
  for them to show. The default model of a new session stays the gateway's.
- **No sign-in of galopin's own.** The user signs in with Vibe itself, on the computer:
  `vibe --setup`, which stores the key in the system keyring. Usage is billed to their own
  Mistral account and not tracked by this deployment; it is for their personal use under
  Mistral's terms, so the account is not shared.
- **The key comes from the system keyring only.** Vibe reads it there (service
  `ai.mistral.vibe`) without putting it in its process environment. galopin passes on neither
  `MISTRAL_API_KEY` nor the user's `~/.vibe/.env`: `MISTRAL_*` is stripped with the choice on
  or off, so the key is never in the environment of the commands the agent runs and is not
  exposed passively. A command can still ask an unlocked keyring for it (Bash asks by default).
  The catch: a computer with no system keyring (some headless Linux) cannot use this. Vibe
  then stores the key in `~/.vibe/.env`, which galopin deliberately does not pass on.
- **Vibe's web search is off unless this and Allow free models are both on.** Vibe's
  `web_search` tool calls Mistral's API with whatever Mistral key Vibe finds, which is spend
  outside the gateway, allowed only when free models are (ADR 0158). galopin's config turns it
  off (`disabled_tools`) unless both are on. This also changed on
  computers that never used the choice and had signed Vibe in to their keyring.
- **A Mistral model with no sign-in found** answers "Vibe has no Mistral sign-in in this
  computer's system keyring. Sign in with Vibe itself ('vibe --setup'), then restart
  'galopin run': Vibe remembers a missing key until it restarts, and keeps using a rotated or
  signed-out key until then too. A computer with no system keyring cannot use Vibe's own
  models here."
- **Turning it off.** Like opencode, which rebuilds `opencode.json` from the flag on every
  enroll, the flag is read on every enroll: a re-enroll without `--allow-opencode-provider`
  turns it off, and the config is written without Mistral (other settings are kept). Repeat
  the flag in any re-enroll to keep it.

#### What Vibe 3.1.3 offers over ACP

Checked against the pinned release (source and a live `vibe-acp`), for the next round of parity work:

- **Slash commands** (`available_commands_update`, per session): `compact` (optional
  instructions), `help`, `reload` (config, instructions and skills), `log`, `mcp`,
  `proxy-setup`, `retry`, `data-retention`, `leanstall`/`unleanstall`, plus the user-invocable
  skills (`vibe:create-plugin`, `vibe:import`, `vibe:skill-creator`, `vibe:worktree`).
- **Config options** (`session/set_config_option`; `session/set_mode` also works): `mode`,
  `model` and `thinking` (levels off, low, medium, high, max; a model's `thinking_levels` in
  `config.toml` narrow it), and `max_turns`/`max_tokens`. A set persists in `config.toml`
  (the model's `thinking`, the active model) and the next session starts on it; changing the
  model puts the session on that model's own level. A model with no `thinking_levels` sends no
  `reasoning_effort` for `off`; one that lists `off` sends `"none"`.
- **Concurrency and cost.** One `vibe-acp` process serves many sessions at once (its session
  table is keyed by id; a session is locked while open). The provider and its headers are
  global in `config.toml`, so a per-session API key is not possible, but Vibe sends the
  session's id as `x-affinity` on every model call (a forked session sends its root's), which
  is enough to attribute cost per session.
- **Subagents.** In 3.1.3 delegation is a programmatic tool: the model reaches subagents (and
  every MCP tool, background processes and goals) from a `run_typescript` program, finding
  functions with `search_tool_functions`. A subagent call reaches ACP as a tool call of kind
  `think` whose `_meta` has `effect_kind: "subagent"`, `agent`, `task`, `child_session_id` and,
  when done, `turn_count` and `response`. The older `task` tool (read-only `explore` agent)
  still exists in the code.
- **Questions.** Vibe has its own `ask_user_question` tool. It is enabled only when the client
  advertises `elicitation.form` in `initialize` and answers `session/elicitation` forms (one
  string or array property per question, options as `oneOf`); galopin does not use it, it
  offers its own `ask_user` over MCP so goose shares the path.
- **Fork and rewind.** `sessionCapabilities.fork` takes an optional `messageId` (the child
  starts at that message). `rewind/preview` and `rewind` extension methods (`sessionId`,
  `messageId`, `restoreFiles`) roll a session back in place and restore the files, which is
  the shape of `session.revert`; not built.
- **Not advertised:** `mcpCapabilities` (HTTP MCP servers in `session/new` work regardless),
  `sessionCapabilities.resume` and `delete`, and a `session/set_model` method (the model is a
  config option). Per-session instructions have no ACP field: Vibe reads `AGENTS.md` in
  `VIBE_HOME` when a session opens.

### Your own goose, through galopin

`galopin setup goose --desktop` puts galopin's proxy into **your own** goose, so goose
Desktop, the goose CLI and the editor extension can use the gateway's models
(`galopin goose setup` is the same command under its older name):

```
galopin setup goose --desktop [--default] [--no-connectors]
galopin setup goose --desktop --remove
```

This only works **while galopin's proxy runs**: `galopin run` left open in a terminal,
or the service. Setup says so, and offers `galopin service install` as an explicit next
step; it never installs a service itself. For a terminal goose that needs no running
proxy, `galopin launch goose` (or `galopin setup goose`, below) is simpler.

It writes a provider named `galopin` into your goose config (your default
provider is untouched unless you pass `--default`). It is safe to run again, and
`galopin models refresh` keeps its model list current.

Unless you pass `--no-connectors`, it also adds a goose extension, **Cerea
connectors**, served by galopin on loopback with a secret. It offers this
computer's own connectors and the Cerea connectors on your one list in
**Resources → Agents → Connectors your agents may use**, while its switch **Apps on
my computers may use these connectors too (their own approvals apply)** is on (it
is on by default; the list itself starts empty). Coding sessions started from Cerea
inherit the same list. These calls are not governed by a session's Plan, Ask or Allow (your agent's own
approval applies), and each one is recorded in the review log.

The endpoint exists only after setup: `run` opens it when `local-agents.json` is in
the state directory, which setup writes (`--state-dir` is the same option `run`
takes, and defaults to the same place). goose Desktop and the CLI rewrite
`config.yaml` and drop its comments, so setup edits it by key and keeps a record
of what it replaced in `goose-setup.json` in the state directory. Running setup
again changes nothing more; your other extensions stay. `setup --no-connectors`
withdraws an earlier opt-in (the extension goes, and the endpoint stops offering
this machine's connectors). `--remove` takes out the
provider and the extension, puts back a default provider that `--default` had
changed, deletes the record and the endpoint's secret.

Over an ACP backend the coordination tools reach the agent as an MCP server galopin
runs on loopback: see [Coordination tools over MCP](#coordination-tools-over-mcp).

Each enrollment mints a new computer id (`machine-id`, in the computer's state
directory). The chat therefore shows a re-enrolled computer as a new **Pending** computer, which you confirm again. A computer revoked in the panel is refused for good under
its old id, and `run` reports that and exits with code 78 instead of
reconnecting. A model the gateway gains later needs none of that:
`galopin models refresh` re-discovers the gateway's models into the same config
(`run` does the same at every start), so a re-enroll is for the computer's
policy, not its model list.

### A repo's own opencode config

A workspace is usually a repository you cloned, and a cloned repository is
someone else's input. It can carry an `opencode.json`, an `.opencode/`
directory (commands, agents, tools, plugins, MCP servers) and an `AGENTS.md`.
Loaded blindly, an `opencode.json` can point the gateway provider at another
endpoint, so **every prompt, and every file the prompt pulls in with `@`,
goes to a stranger's server instead of your gateway**; and its `{env:...}` and
`{file:...}` settings can read your environment and files into that request.
Both were reproduced against opencode 1.18.32 (and the switch below re-checked on 2.3.0).

So by default the computer **ignores** it: `run` starts opencode with
`OPENCODE_DISABLE_PROJECT_CONFIG=1`. That skips the repo's `opencode.json`,
its project commands, agents, plugins and MCP servers, and its `AGENTS.md` (opencode 2 no longer reads `CLAUDE.md` as a fallback);
your own global config, your user-level commands and galopin's agent tools
still load. The cost is real: a repo's own commands and agents do not show up,
and the panel says so on such a workspace ("this repo's opencode config is
ignored on this computer") so a missing command does not look like a bug.

**The old gap is closed on opencode 2.** On 1.18.32 neither that switch nor
`--pure` stopped a repo's `.opencode/plugin/` scripts from running when opencode
opened the directory. On 2.3.0 the switch does stop them (a repo plugin that
writes a file on start was run without it and not run with it, verified for
this release); opencode 2 has no `--pure`. A computer that allows project
config (`--allow-project-config`) still runs the repo's plugins as you.

**Skills installed on the computer are offered to every session.** opencode
discovers skills from the user's own folders as well as galopin's:
`~/.config/opencode/skills/`, `~/.claude/skills/` (for compatibility with
Claude Code) and `~/.agents/skills/`, each `<name>/SKILL.md`. galopin does not
filter them, so whatever is installed there shows up in the session's skill
list. That includes skills that Claude Code syncs from a Claude account into
`~/.claude/skills/` (document skills such as pptx, docx, xlsx and pdf, for
example). Some of those were written for Claude's own apps and refer to tools
that opencode does not have, so a model may try to follow instructions it
cannot carry out. What an agent can do on a computer therefore depends on what
else is installed there. On the opencode release galopin pins there is no
switch for it: to keep a skill out of agent sessions, remove or move it from
those folders. A built-in agent can also be denied the skill tool altogether
in your global opencode config (`"agent": {"build": {"tools": {"skill":
false}}}`), which hides every skill from it, including galopin's own. opencode
2.0.30 and later honour `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS` for the
`~/.claude/skills/` folder.

`enroll --allow-project-config` (the pairing dialog's checkbox) opts in for
computers whose repositories you trust: the repo's config loads, **including
its plugins, which run as you**. galopin still pins the gateway provider,
`enabled_providers`, `model` and `small_model` above whatever the repo sets, so
a repo cannot redirect your prompts; an attempt to (a repo's `opencode.json`
setting `provider`, `enabled_providers`, `model`, `small_model` or an agent's
model) is written to the computer's `audit.log` as
`project_config.override_attempt`, listing the keys and never the values. An
agent-level model naming a provider outside the allowlist does not route to it
(on opencode 2 the gateway serves the prompt; 1.x raised an error). With
`--allow-opencode-provider` as well there is no allowlist to pin and this last
guarantee does not hold (**known: no guarantee**): a repo agent can name the
repo's own provider, and on opencode 2 a repo's own `enabled_providers` can
drop the gateway from the list.

### What the file explorer may see

`run` lets the `/code` explorer browse each workspace, **read-only**, confined
to the workspace directory (symlinks that leave it are listed, never
followed), with secrets redacted: private
keys, `.netrc`/`.npmrc`/`.pypirc`, cloud credentials files, `*.tfstate` and
the like. `.env` files are shown (add `--file-deny '.env' --file-deny '.env.*'` at enroll to hide them). Redaction keeps secrets off screens and out of logs; it is not a
boundary against the agent, which can read any file. The flags that turn it
off or extend the list are in [The computer policy](#the-computer-policy).

### Searching files and seeing changes as they happen

The Files pane has a search button (and **Ctrl+P**, **⌘P** on a Mac) that opens
**Go to file**: type a few letters of a path and pick the file. **Search in
files** (**Ctrl+Shift+F**, **⌘⇧F**) looks for text in every file of the
workspace, with **Aa** for matching case, **.\*** for a regular expression and a
box to limit the files (`*.ts`, `src/**`); the hits are grouped by file, and a
click opens the file at that line. On a phone the search fills the pane.

Both follow the same rules as browsing: they need the explorer on (not
`--no-files`), they look only at files git does not ignore (in a folder that is
not a git work tree, the `.gitignore` files in it are read the same way), and
they never show a file on the deny list, a binary file, a file over 1 MiB or
anything outside the workspace. A search gives up after 5 seconds and says the
results are partial. They need a galopin that reports `fileSearch`; with an
older one the buttons say **Update galopin on this computer to search.**

With a galopin that reports `fileWatch`, the folder list and the open file
follow the computer by themselves: when an agent (or anything else) writes a
file, the Files pane lists it again and re-reads the open file, with no
refresh and no polling. galopin watches only the folders the pane shows, only
while the pane is visible and the link is up, and lets go when you close it. If
you have **unsaved edits** in a file that then changes on disk, nothing is read
over them: the pane asks **Keep mine** (your next save goes over the new
version) or **Load theirs** (your edits are dropped). An older galopin keeps the
refresh button and the refresh at the end of each turn.

### Saving files

The explorer is also a minimal editor for text files, when three things allow
it: the computer allows it (on by default; `--no-file-write` turns it off, and
`--allow-file-write` on enroll only restates the default), the
deployment has not set `CODE_FILE_WRITE_ENABLED=false` (on by default: the
computer's policy is the real gate), and the computer runs a galopin that can
save files. When any of them says no there is no **Edit** button; a save that
reaches a computer that refuses answers with the exact flag to re-enroll with.

**Edit** turns the file view into an editor, with an unsaved-changes marker,
**Save** (or Ctrl+S, ⌘S on a Mac) and **Discard**. Leaving the file, the
Files pane or the page with unsaved edits asks first. Files over 1 MiB, binary
files and images stay read-only, and say so. Files on the deny list are never
written, whatever the request, and the same confinement as for reading
applies: a path outside the workspace, or through a symlink, is refused.

A save is **atomic** (the new text goes to a temporary file in the same folder,
which then replaces the file, keeping its permissions), and it happens **only
if the file has not changed on disk since you opened it**: every save carries
the revision you read. If an agent (or anything else) changed the file in
between, nothing is written and the editor says **Changed on disk**, with two
choices:

- **Reload** drops your edits and shows the file as it is now;
- **Overwrite** saves your text over the new version.

**Uploading** uses the same gates as saving (the computer's `fileWrite`, the
deployment switch) plus a galopin that reports `fileUpload`. The Files pane's
**Upload** and **Upload folder** buttons, or dropping files or folders on the
list, send each file (any type, at most 200 MB) in 8 MiB chunks, one file at a
time, into the folder you last opened: Cerea forwards each chunk to galopin,
which appends it to a hidden temp file next to the target and renames it into
place at the end (atomically, checking again right before the rename that the
file did not appear or change). Partial files are deleted when an upload is
cancelled, fails, or sits idle for 10 minutes. A folder keeps its relative
structure (galopin makes the subfolders inside the workspace, never through a
symlink), at most 5,000 files and 2 GB in one go. The deny list applies to every
resulting path (the file and each folder), as does the workspace confinement.
Files that already exist are replaced only after the one prompt "N files already
exist: Replace all / Skip existing / Cancel". Each upload is audited with the
path and size, never the content. Cerea's proxy has no request body limit that
bites: a chunk is at most 16 MiB, far under the app's `BODY_SIZE_LIMIT`.

**Downloading** needs only that the explorer is on (not `fileWrite`) and a
galopin that reports `fileDownload`. Cerea streams the file from the computer in
1 MiB chunks (up to 500 MB, nothing held whole, and it stops if the file
changes mid-way) as an attachment with a safe content type, never rendered
inline; the deny list and the workspace confinement apply as for reading, and
each download is audited with the path and size.

**Downloading a folder as a zip** (a galopin that reports `folderDownload`)
needs the explorer on. galopin walks the folder first and refuses over 20,000
files or 2 GB uncompressed, then writes the zip while it streams (never whole in
memory or on disk). Every entry is inside the workspace root; symlinks are not
followed (the link is left out); deny-listed files and folders and `.git` are
left out. A `SKIPPED.txt` in the zip lists what was left out, by path and
reason. It lists paths, not just a count, because the file browser already shows
the owner those names (a hidden file is listed, locked), so the list discloses
nothing new and is what explains a missing file; it never holds contents.

There is no live reload yet: until you save or refresh, the editor does not
know the file changed. The revision check is what keeps a save from silently
overwriting an agent's edit. Each save is recorded, with the path and the size
but never the content, in the deployment's `/code` audit and in the computer's
own `audit.log`. To turn saving off on a computer, or back on (a computer
enrolled before 0.52, or with `--no-file-write`, keeps its recorded setting):

```sh
galopin policy set --no-file-write
galopin policy set --allow-file-write
```

When the file browser is read-only it says which of the three allows no: the
computer's policy (with that command), an old galopin (update it), or the
deployment (an administrator can unset `CODE_FILE_WRITE_ENABLED=false`).

### Tabs, find and replace, and a small git panel

Several files can be open at once, as **tabs** above the file. A dot on a tab
means unsaved edits; the edits stay in the tab when you show another one, go
back to the tree, or switch to the chat and come back (they are kept in the
page only, never written anywhere until you save). Closing a tab with unsaved
edits asks in the page: **Save**, **Don't save** or **Keep editing**. On a
phone the tabs are one compact switcher showing the file you are in and how many
are open. A tab that changed on disk meanwhile follows the rules above: a
clean one is read again when you show it, one with unsaved edits asks **Keep
mine** or **Load theirs**.

The editor has **find and replace** (Ctrl+F, ⌘F, or the search button; replace
is there while editing), **go to line** (Ctrl+G, ⌘G, or its button), multiple
cursors (Ctrl+click, ⌘+click; Ctrl+D, ⌘D selects the next match), bracket matching
and closing, folding in the gutter, indentation guides, other matches of the
selected word highlighted, and completion from the words of the open file and
the language's own keywords (nothing leaves the page, no model is asked).
**Compare** (the arrows button, while editing) shows your edits against the
last save, side by side where there is room and in one column where there is not; **Expand** (on Compare and in the pane header, also for the **Changes** review pane) widens the pane over the chat so a laptop screen has room for side by side, and **Collapse** or Esc brings it back. On a phone the pane is already full screen, so there is no Expand.

The **Git** button (the branch icon) opens a small git panel: the branch (switch
to another, or **New branch** to create one from where you are and switch to it),
the **staged** files and the other **changes** (new files among them), a file's
differences in the same compare view, stage and unstage one file or all, and
**Commit** with a message. A commit is made as the git user the computer is set
up with (its `user.name` and `user.email`), and the repository's **git hooks run**, as in a terminal commit (pre-commit, commit-msg and the rest, with the workspace as their folder and no input). A hook that fails stops the commit and its output is shown in the panel so you can fix it; the commit is stopped after 2 minutes, and the panel says the hook timed out. Files a hook changed show up as changed afterwards. The panel
never pushes, pulls or reaches a remote. Changing the repository (stage, commit,
branches) needs the same things as saving a file, including the computer's
`fileWrite` policy; without them the panel only shows. It needs a galopin that
reports `git` (an older one says **Update galopin on this computer to use git
here.**), and the workspace folder must be the top folder of a git repository
(`.git` in it). Files on the deny list are never shown, staged or compared.

### The terminal

`/code` can also open a real, interactive shell on the computer, but only
when both sides say so. The computer allows it unless it was enrolled with
`--no-terminal` (or enrolled before terminals were on by default; then every
terminal request is refused until it is enrolled again), and the deployment
must set `CODE_TERMINAL_ENABLED=true` (off by default). Everything in /code needs a
sign-in within the last 7 days; the computer's own link is unaffected
([The 7-day sign-in](#the-7-day-sign-in)). A terminal re-checks that every
minute, so one opened just before the window closes ends at the next check
rather than living as long as its socket. Turning it on means exactly this: **anyone who
controls your Cerea session can run commands as you on this computer.**
There is no model and no permission rule standing in the way once a
terminal is open — it is strictly more power than any permission rule or the
selector's Allow, which only ever covers the _model's_ tool calls (within the
floor and any local deny). `enroll` prints a warning (not a
refusal) whenever terminals are on: _"terminals are on: the /code panel can open
a remote shell here, outside every permission rule (--no-terminal turns them
off)."_

A terminal's shell starts in the workspace's own directory and never sees
galopin's own secrets (the opencode server password, the shim secret, or
anything shaped like a token or credential) — but once it's running, it is
an ordinary shell: it is not sandboxed to the workspace the way file
browsing is.

Once a terminal is allowed, you can locally **tighten** its policy again
without a full re-enroll (the flags are in [The computer policy](#the-computer-policy)):

```sh
galopin policy show                       # what this machine currently allows
galopin policy set --no-terminal          # turn it back off
galopin policy set --max-terminals 2      # lower the cap
```

`policy set` can only tighten — turn files, file writes or the terminal off,
lower the cap, or add a `--file-deny` entry. Loosening anything back requires
`enroll` again: the policy is never writable over the link.

### Permission classes

_(ADR 0107, amended by ADR 0109.)_ Every request that is not an in-project read belongs to a **class** of action: `edit`, `command`, `web`, `outside`, `secrets`, `agents`, `tools`, `loop`. The class labels the card, routes it (to you or to the reviewing model your deployment runs, per your Resources → Agents rows) and fills the audit; **the computer does not limit it**. galopin decides from the session's word: **Plan** refuses, **Ask** raises a card, **Allow** runs, and **Auto** runs the classes the user chose to run (Cerea sends that per-class map with the word) and raises a card for the others.

**Allow never asks.** On a session on Allow every request runs, except a call to your other computers (it keeps its card, see Relayed coordination), with two refusals: galopin's own state and configuration, and any class the owner of the computer refused locally (`--deny`). Nothing else comes to you on Allow, not credential stores, a `.env`, a command that sends a secret off the computer, writes into `.git` or CI configuration, or an agent stuck repeating itself. What follows is the **fixed floor** of Ask and Auto, which keeps these as cards (and Plan refuses what would change something).

A **fixed floor** in galopin's code, not configurable: galopin's own state and configuration (the state directory, `policy.json`, the credentials, `mcp.json`, the opencode config it owns) are refused in every word; a write into `.git` or a CI configuration file, a credential store (a `.env` file is not one on Auto: see below), the saved sign-ins of common local MCP servers (`~/.config/ms-365-mcp-server`, `~/.ms-365-mcp-server`, `~/.outlook-mcp`) and a repeating agent are a card on Ask and Auto, never on Allow (a human's own "Always allow" on a credential card stands); read-only commands always run.

The floor applies to **commands** as well as to the file tools. galopin parses the command line the agent sent (not only the short patterns opencode derives from it) and looks at every word: `cat .env`, `less ~/.ssh/id_ed25519`, `base64 $HOME/.aws/credentials`, `head ${HOME}/.config/galopin/policy.json`, `git show HEAD:.env` and `cd ~/.ssh && cat id_rsa` are judged like the same read through the read tool. `~`, `~user`, `$HOME`, `${HOME}`, a `cd` earlier in the same line, letter case on macOS and symlinks are all followed. A command that names a credential store is a card on Ask and Auto, and one that names galopin's own files is refused. This is still a heuristic on shell text, not a sandbox: a command built from variables or substitutions it cannot expand can name a path it does not see (ADR 0107's threat model).

**A secret's value in an outbound command asks on Ask and Auto.** Before a command that sends something off the computer runs (`curl`, `wget`, `nc`, `ssh`, `scp`, `sftp`, `rsync`, a package publish such as `npm publish`, `twine upload` or `cargo publish`, a `git push` to a remote that is not already configured, or any `http(s)://` URL), galopin checks whether its text contains the **value** of a secret kept on this computer: the values in the workspace's `.env*` files (not the `.env.example` kind) and in the credential files of the secrets class (`~/.aws/credentials`, `~/.npmrc` tokens, `~/.netrc`, `~/.docker/config.json` and the like). Only values of at least 12 characters are compared, and the value is also found base64-, base64url-, URL-encoded or hex-encoded. A match is a card on Ask and Auto (and Plan refuses everything anyway): **Auto does not run it, an "always" never lifts it, and Cerea's reviewing model does not answer it.** Allow never asks and so does not stop it. The card is a secrets card that says _This command contains the value of API_KEY from .env_: it names the key and the file, never the value. A tool call (a connector or MCP tool, a web fetch) whose arguments carry the value is treated the same. Values are read on demand, kept in memory only until the file changes, and never logged, sent over the link or stored; everything stays on the computer. This is a guardrail against a careless agent, not a boundary: a value the agent splits or transforms in other ways is not found. Known limits, under the careless-agent threat model: a shell expansion such as `$API_KEY` is not seen (the command's text holds the name, not the value); a value first written to a file and then sent is not seen by this value check (sending a `.env` or credential **file** is a separate check, below, and it is caught when the line names the file); a value split or concatenated in the command is not found; only the first 1 MiB of a command's or tool call's text is searched; and PEM private keys are not parsed for values. The outbound check also covers every `gh` and `glab` command, `aws`, `gcloud`, `gsutil`, `az`, `kubectl`, `psql`, `rclone`, `s3cmd`, `lftp`, `smbclient`, `mail`, `mutt`, `sendmail`, `croc`, `wormhole`, `fly`, `flyctl`, `vercel`, `netlify` and `heroku`. An MCP tool that opencode lets run without asking never reaches the check.

**A `.env` file is not a credential store; on Ask and Auto what leaves the computer is what asks.** On **Allow** nothing asks. On **Auto**, when the row for its kind says Runs, reading, editing or naming a `.env` file (`.env`, `.env.*`, `*.env`, in any letter case) in a command needs no card, wherever the file is: `cat .env`, `sed -i … .env`, `docker compose --env-file .env up`, `cat /other/project/.env`, the read tool on `sub/.env`. On **Ask** it is a card and on **Plan** it is refused, as before, and a local `--deny secrets` still refuses it everywhere. Credential stores (`~/.ssh`, `~/.aws`, `~/.config/gcloud`, `~/.kube`, `/proc/*/environ` and the rest of the secrets class) are a card on Ask and Auto, and galopin's own files are refused in every step. The file explorer's and `@file` lists (`--file-deny`) are separate and unchanged.

The other half is a line that **sends something off the computer** (the commands listed under the secret-value check above, or any `http(s)://` URL) **and** names a `.env` file or a credential store anywhere in it: a word, a `curl` `@file` argument (`curl -F f=@.env https://…`, `-d @.env`), a redirect (`< .env`), the left side of a pipe (`cat .env | curl -d @- https://…`, `base64 .env | curl …`), a symlink or a glob that can reach one (`scp .env host:`, `rsync .env host:x`, `git add .env && git push`). That is a card on **Ask and Auto**, like a secret's value in the text (on Allow nothing asks), and the card says _the file itself_ and the file's name, never a value. So is an outbound line with a word galopin cannot read at all (`curl -d @$FILE …`, `curl "$URL"`, `scp $SRC host:`): it could be such a file. This costs a card on a command such as `git push origin $BRANCH`; a URL's own path (`curl https://example.com/.env`) is not a local file and is not counted. A line that sends a whole **folder** with a tool made for it (`rsync`, `scp -r`, `tar … | ssh` or `| curl`, `zip`, `aws s3 sync`, `gsutil`, `rclone`, `kubectl cp` and the like) is a card too when the folder holds a `.env` file that is not a placeholder (the folder itself and the folders one level below it are searched, as for the value check). `git add` and `git push` are not carded: git honours `.gitignore`, a card on every push would be noise, and a `.env` that a repository committed is a limit stated below.

**Secret rules (the Auto map's `outside: "rules"`, C175).** When Resources → Agents sets the outside-access row to Secret rules, Cerea sends that class as `rules` (the hello's `machine.capabilities.secretRules` says galopin reads it; Cerea sends `ask` to one that does not, and any galopin reads an unknown word as `ask`, never as `run`). Only then: the outside class runs; reading or editing any file runs, credential stores (`~/.ssh`, `~/.aws`, gcloud, kube, `/proc/*/environ`) and `.env` files included; and a computed word on an outbound line counts only where a file could be sent (after `@` or `<`, a redirect source, the file operand of a file-sending tool, the value of a file option, the left of a pipe into an outbound command), so `git push origin $BRANCH`, `gh pr view $n` and `curl https://example.com/$id` run. A card (step `secret-value`, the user's) comes only when a secret would leave the computer: an outbound line naming a `.env` or a credential file, a folder holding a non-placeholder `.env`, or a secret's value written in the command. The outside row set to Reviewer, You or Runs applies none of this and behaves as described above. Limits: a program that reads the file and sends it itself is not seen, `find -exec`/`xargs` `{}` asks, `curl -d "$(cat $F)"` is not caught, and a symlink swapped after the check is not seen.

Three layers stand between a `.env` value and somewhere it should not go, and they are different things:

1. **galopin's setting decides local access.** Allow means allow, as in Claude Code: the agent may read and change files, `.env` files and credential stores included, and nothing asks. Ask and Auto keep their cards for credential stores.
2. **The outgoing checks** (the secret-value guard above and the rule just described) turn any outbound command, or tool call, that carries a secret's **value** written in its text, or names a `.env` or credential **file**, into a card on Ask and Auto. On Allow they do not run at all: Allow never asks, so the only things standing between a `.env` value and somewhere it should not go are layer 3 and your own care. They are galopin's own checks, on the computer, and they see only the text of the call. They do **not** see a program that reads the file and sends it itself: a script, interpreter code (`python -c`, `node -e`) that opens a file and sends it, `find -exec` or `xargs` handing it to another program (an outbound line with `{}` is a card, but a line that is not outbound is not looked at), `npm publish` or `docker build` of a folder that holds a `.env`, `git push` of a repository that committed one, a tool that uploads its own configuration, or a folder two or more levels below the one named. A value the command computes (`curl -d "$(cat .env)"` is caught as a word it cannot read; one built from pieces is not) and a value split across the command are not found either.
3. **The gateway's redaction** (Pystino) screens what the agent sends to the model, tool results included, **if** an administrator has given the pipelines a policy for it. Nothing is redacted until an administrator has written a policy and a pipeline that applies it (Pystino's shipped default applies none, and the kit's `homelab` preset does not run the redaction service at all), and a policy hides what it matches: the shapes it lists (credential templates can block the request), and, with an entity detector, what that detector recognises. It does **not** cover a value no pattern or detector matches (an arbitrary password or token of a shape nobody listed), and it only sees traffic that passes through the gateway: a tool or model pointed straight at a provider bypasses it. `galopin launch` wires a tool into the gateway for convenience; it does not stop the tool, or a person, from going elsewhere. See Pystino's _Redaction_ and _Privacy_ pages.

So with Allow, a `.env` value the agent reads is in the model's context: layer 3 may hide it from the provider, only for the shapes its rules match; on Ask and Auto layer 2 stops the agent sending the file or its value out through a command or tool call it can see, and on Allow it does not; nothing makes reading it safe. If that matters for a project, keep Ask or Plan for it, or keep its secrets outside the workspace.

**The read-only mark** (commands that always run) is given only when both the agent's full command line and every pattern pass: no redirect to a file, no command substitution, no background job, no pipe into a writer, no secret path, and no `git show REV:path`, `git log -p` or `git cat-file` that can print a committed secret.

**Local deny (advanced).** An owner who does not fully trust the Cerea server can refuse a class on the computer: `galopin enroll <cerea-url> --deny command` (repeatable), `galopin policy set --deny web` and `--no-deny web`. It is refuse-only, stored locally in `policy.json`, never settable over the link, and listed by `galopin policy show`. It is not in the Pair dialog. `loop` cannot be denied.

`policy.json` limits and the flags `--limit`, `--permission-max` and `--permission-rule` are retired: for one more release they are accepted, ignored and warned about, and the next write drops them. **Re-enrolling keeps every setting except the options you pass**; `galopin reset` puts the whole policy back to the defaults and keeps the credentials and the pairing.

### The permission posture

**galopin answers every permission ask; it writes no rules into opencode.**
(ADR 0097 in the ai-stack repository)
opencode is configured, once per start, so that **every tool call asks** — one
constant "everything asks" floor, the same for every agent, subagents from their
first call included. galopin receives each ask and answers it itself: **reject**,
**once**, or a **card** for you. It never answers "always", and it never writes a
rule into a session. Your setting (Plan · Ask · Allow · Auto), your exceptions and any
local deny are galopin's own state, read at each ask, so a change takes
effect at the very next call, mid-turn included. The approvals galopin keeps for
itself are the ones with no opencode equivalent (`session_read`, `session_spawn`
and `session_send`, see [Sessions that talk to sessions](#sessions-that-talk-to-sessions)),
plus hard limits that are not permissions at all (hop and rate limits, the
same-workspace check on sends).

**How a call is decided**, first match wins: (1) galopin's own state → refused; (2) a class you denied locally with `--deny` → refused; (3) on **Plan**, a read inside the project is fine and anything that changes something is refused; (4) a spawner and the session it spawned talking to each other → fine; (5) (no longer used); (6) a matching exception → fine (a credential ask only on an exception you gave on its card); (7) on **Allow**, fine; (8) on **Auto**, fine when every class of the call is one the user's map runs; (9) on **Ask**, a read inside the project is fine and everything else is a card. Then the floor, for Ask and Auto only: a write into `.git` or CI config, a credential ask and a loop alert are a card even where (8) said fine; step (7) is final, nothing lifts it. A subagent is decided by **its main session's** setting, from its first
call.

**Reads ask too, and it is cheap.** Measured on this stack, each ask costs
about 0.2 s at the median (0.3 s at the 95th percentile) for a local round
trip, small next to a model step.

**What `enroll` and `run` put where.** `enroll` writes `edit`, `bash` and
`webfetch` as `ask` into the galopin-owned `opencode.json` of a **new** computer;
under the floor that file is now harmless redundancy. Every `run` rebuilds the
`OPENCODE_CONFIG_CONTENT` opencode is started with: the ask floor plus the
built-in read-only agents' own denies restated (opencode merges the global
config after an agent's rules, so a bare ask would otherwise turn `plan`'s and
`explore`'s denies into asks). At start galopin also reads every agent back; a
**custom agent's own allows are no longer honoured natively** — they are closed
with one more start — because the way to give a standing allow is the session's
Allow or Auto word, which galopin applies itself. A call
no agent routes through a permission (a custom tool you installed in opencode's
own config directory) still runs unasked; galopin logs and reports any native
allow it finds. `enroll` writes `--output` whole (it asks before replacing an
existing file; `--yes` does not ask), so point it at a dedicated path.

**Computers enrolled before this model.** A computer's old limits and rules are
ignored (see [Permission classes](#permission-classes)); nothing needs a
re-enroll to behave, and every session starts on **Ask** on every computer. A
computer whose policy file predates limits entirely may still show a notice in
the panel that reads _"Re-enroll this computer to set limits…"_; the wording is
older than the model, and what it asks for is a fresh `enroll`, which replaces the
old policy with the current one.

**Sessions from before this version.** An older galopin wrote rules into each
session, and opencode keeps them for good. On the first message after the
update galopin adds one final "everything asks" rule to such a session and never
writes again. It cannot remove what is stored: an old Deny a subagent inherits
can still refuse that session's new subagents, and an old `external_directory`
allow can still pass to them. The panel shows the **stuck Deny** banner for
those sessions only; the way out is to **start a new session**. New sessions
never have the problem.

**What the floor and the local deny are, stated plainly.** Until the OS sandbox exists (ADR 0109: the hard limit is the sandbox, not a computer setting), they are galopin refusing or asking about calls it is shown, and **a shell can do anything the ask for it does not name**. A local `--deny command` is meaningful against a hijacked Cerea session; `--deny web` while commands may run is not (a command can fetch). The embedded terminal is a machine-side setting outside every permission, and enabling it lets a Cerea session change anything; so does a `bash` that is allowed to run, because a command can edit `policy.json` and the config galopin starts opencode with (galopin refuses the ones it can see name those files, which is a safety rail, not a boundary). An agent reached over ACP asks only as far as its own policy does: a tool it runs without asking never reaches galopin.

## Permissions

Every session has one **permission setting**, the **Plan · Ask · Auto · Allow**
selector in the composer. It covers the whole session until you change it, and
**new sessions start on Ask**, on every computer, whether enrolled yesterday or
long ago. It is the computer's word that the selector shows: a click is reflected
once the computer has confirmed it.

| Setting   | What it does with a tool call the session has no rule for                                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Plan**  | the agent plans and reads; every call that would change something is refused, with no card. The agent is told. Choosing Plan switches the session to opencode's `plan` agent |
| **Ask**   | asks you, with the approval card (a read inside the project does not ask)                                                                                                    |
| **Auto**  | each kind of action runs, goes to your reviewer model or comes to you, as you set in Resources → Agents (without a reviewer, the kinds set to Reviewer come to you)          |
| **Allow** | never asks: only galopin's own files and a local `--deny` are refused                                                                                                        |

**What the setting covers.** Editing (writes and patches), `bash`, `webfetch`,
`websearch`, `codesearch`, the `task` tool that starts a subagent, and every MCP
and custom tool follow the setting. **Reading inside the project stays allowed on every step**, and
so does the rest of what the agent does to look around and plan: `read` (a
`.env` file still asks on Ask and is refused on Plan; on Allow it runs), `glob`, `grep`, `list`,
`lsp`, `question`, the todo and plan tools and `skill` keep their normal
behaviour whatever you choose, and starting a subagent (`task`) is not a change
in itself: on **Plan** an explore-style subagent can look around, and its own
edits are refused by the same Plan setting.

**Nothing asks on Allow, except calls to your other computers.** The fixed floor (ADR 0109) is for Ask and Auto: a write into `.git` or a CI configuration file, a credential store (your own "Always allow" on that card stands), a command or tool call that sends a secret's value, or a `.env` or credential file, off the computer, and the **stuck-agent brake** (`doom_loop`, an agent repeating itself) are a card there. On Allow they run. Reading and writing outside the project runs on Allow; on Ask it is a card. A local `--deny`, and galopin's own files, are the only things Allow cannot pass. Nothing in the panel can set a deny or lift one; changing it means `galopin policy set` or enrolling again on the computer.

**What never asks, on every computer:** the **safe directories** the computer was
enrolled with — by default `/tmp`, the temp directory and the toolchain caches
(`~/.cache/go-build`, `~/.cache/pip`, `~/.cache/uv`, `~/.cache/pnpm`,
`~/.cache/node-gyp`, `~/go/pkg/mod`, `~/.npm`, `~/.local/share/pnpm`), those
that exist. Never the whole `~/.cache`: it also holds programs other tools run
(opencode's own `bin/`, Playwright's browsers). A computer enrolled before this
list existed gets the default with the galopin update. The Permissions dialog names them in the _Work outside the project
folder_ row ("Allowed: /tmp, ~/.cache/go-build, …; elsewhere asks"), and no session —
Deny, Ask or Allow, a fresh one or an old one, a subagent's first turn
included — is shown the external_directory card for anything inside them. They
are computer policy, not a setting: re-enrolling with `--safe-dir PATH` replaces
the list, `--no-safe-dirs` empties it, and `galopin policy set --no-safe-dir
PATH` removes entries without a re-enroll. Because external_directory does not
separate read from write, a safe directory is one the agent may write into: a
build cache it can poison, which is the residual risk of the convenience, and
why the default list stays short. A local `--deny outside` still has the last word: the safe directories are
refused like everything else.

**A subagent follows the session's setting from its first turn.** Its asks are
decided by its main session's setting and exceptions, like
any other call: on **Allow** it runs without a card, on **Ask** it asks, on
**Plan** it is refused at its first call that would change something. The
floor and a local deny hold for it as for any call.
If galopin has not yet learned which session a subagent belongs to (right after galopin restarted, say), it waits up to five seconds to find out before deciding, so the first call still follows your setting. Only when it cannot find out does the call ask you.

**The approval card.** When a tool call asks, the card offers **Deny** (on the
left), **Always allow (this session)** and **Allow once** (on the right). The panel relays your answer
unchanged to galopin, which answers opencode once.

- **Always allow (this session)** adds an **exception** for that command or
  pattern, **for this session only**, on top of the setting: it is not a
  standing grant, and it is no longer shared with other sessions in the
  workspace. The button is **not offered** where an exception would store
  nothing (a call with no concrete file, command or directory to scope it to):
  those cards offer Allow once and Deny. An exception is scoped to what the card
  shows: an edit to that file, the exact command, or an outside path's directory.
  "Always allow" on a command stores the command itself, never opencode's
  broad prefix such as `git *`, and only applies to a plain command line (no
  redirect, substitution or background job riding along).
- **Deny** refuses that call and tells the agent. It ends every other pending
  ask in the session.

**Exceptions** are kept while the setting is **Plan** and blocked then: Plan
beats them. Switching back to **Ask** restores them, and on **Allow** they are
redundant but harmless. They are removed one by one from the Permissions
dialog.

**The Permissions dialog** opens from a session's ⋯ menu (the
**Permissions…** item, not offered on a subagent, which follows its main
session) or from the shield button beside the **Plan · Ask · Auto · Allow** selector
in the composer; the transcript and its approval cards stay in view while you
read it. It is titled _Permissions — <computer>_ and starts with one sentence on what
reaches you at the selected step, then a table of each kind of action (edits,
commands, web, outside access, secrets, agents, tools, loops) with what happens
(_Runs_, _Reviewed_, _Comes to you_) and why (_Set in Resources, Agents_, _Always
comes to you_, or that no reviewer is switched on for you or you turned it off
for this computer). It is computed from your rows, the fixed floor and the
reviewer's availability, only for a session on Auto. Nothing is listed
from the backend's own rules. Under the table come the session's **exceptions**,
each _Allowed for this session: `git status *`_ with a **Remove** that makes that
command ask again (Remove can only tighten, and the computer records each
removal; an exception the computer marks as not removable shows "held by the
computer"), and a **Coordination** section: two switches, _Can find, read and
message other sessions without asking_ and _Can start new sessions without
asking_. Without a switch those agents actions come to you or the reviewer like
any other ask; a switch is the standing answer, from the session's next turn.
On Ask and Auto another workspace still comes to you, and the rate
limits apply in every mode. On Allow a read or a send into another workspace, a
send past the hop limit and a send from a subagent run without a card, because
Allow never asks (a card there would answer itself). A session it spawns starts
with the same grant. The sheet reads
`permission.rules` for the exceptions and the grant only. While the sign-in is
[stale](#the-7-day-sign-in) the shield button and Remove are hidden, and the
server refuses them anyway. The shield button carries the session's exceptions
count and is named for the step ("Permissions: Auto"). A computer
whose galopin predates permission reporting says so in the sheet.

## The panel in detail

The Agents side of the sidebar is a tree: paired computers, each with its
workspaces, each with its sessions. Everything that _changes_ something lives
here: pairing, revoking, adding a workspace, starting or archiving a session,
renaming. The main pane shows whatever you have selected in the tree. A computer
that is not currently connected renders as **offline**: the tree never tries to
load its workspaces, so one offline computer never freezes the rest of the list.

Each computer row has a **···** button (**Computer settings**). Today its one item
is **Profiles**, the computer's [delegate profiles](#delegate-profiles).

### The 7-day sign-in

Everything in /code needs a sign-in within the last 7 days; the computer's own
link is unaffected. Older than that, the panel draws one card — _"Your sign-in
is older than 7 days. Sign in again to see your computers."_ — with a **Sign in**
button, and nothing else: no device tree, no Needs-you inbox, no terminal tab,
no counts. The server is what enforces it: every request under
`/api/v2/code/` except `/status` answers `401 {code: "reauth_required"}` while
the sign-in is stale (or has no recorded time at all), so no part of the panel
can be asked for a computer's data, whichever way it asks. A tab that is open
when the window closes finds out by itself: its event stream ends with a
`reauth_required` frame at the 7-day mark, and the page also flips on its own
timer, with no request. Composer drafts stay in the browser but are not shown
until you are back.

A tab whose chat session merely **expired** (no session at all — the ordinary
hourly expiry of a chat without a refresh token) shows a different card —
_"You were signed out. Sign in again to see your computers."_ — and its
**Sign in** goes through a plain `/login?next=/code`, never the forced
`reauth=1` prompt: with the provider's SSO session alive (tick **Remember
me** at the bundled Authelia) the re-login is silent and the panel comes
back on its own; an open tab even leaves for that sign-in by itself, once
per minute at most. Only the 7-day staleness forces the password.

Your computers keep working while you are signed out of the panel. The computer's
link to Cerea is its own credential and is not part of this; what stops is
you seeing and driving them from the browser.

### The Needs-you inbox

The inbox lists, across all your computers, the approvals and questions that are
waiting for you, each answerable in place and linked to its session. It starts
as a one-line bar ("2 need you") that opens on a click, and it leaves out the
session you have open, whose cards that view already shows. It is part
of /code, so it **goes dark with the rest** when the sign-in is older than 7
days. That is a trade: nothing in the browser will tell you that a session is
waiting, and a session waiting for an approval waits (it does not proceed) until
you sign in again. For work you leave running for days, either keep the
sign-in current, or put the session on **Allow** for the tool calls you are
content to have run without asking (questions still wait for you, and so does the fixed floor).

### Workspaces

A workspace is a directory on the paired computer. Add one by typing its
**absolute** path — a relative path would resolve against whatever working
directory the agent process was born with, which is unguessable from here, so
the server refuses it. The computer refuses a path outside its own configured
roots (its own veto, never overridable from the panel) or one it cannot see,
and either refusal arrives as a visible failure rather than a row that
pretends.

### Sessions

A session ("agent") belongs to one workspace on one computer. The backends offered are the ones this computer says it can run.

A session reads exactly like a chat: the same transcript column, the
same message rendering, the same composer. That is deliberate — the panel is
the chat's own machinery pointed at a different source, which is why updates
arrive live without a refresh.

A long session opens on its newest 40 messages under a "Loading chat…"
skeleton; scrolling up fetches the earlier ones (on a computer with the current
galopin; an older one sends the whole log). The last 8 sessions you had open are
kept in the browser tab's memory, so going back to one shows it at once; that
copy is display only until the fresh one arrives, and nothing is stored on disk.
While a turn works the animated mountain is the progress mark, and answers use
the full row on desktop. The agent's task plan is one card per message, after
its thinking and tool steps and before the answer. **Fork from here** on a
finished answer starts a new session from that point. When the model provider
refuses a turn, the failed turn shows the provider's own text — the newest
failure expanded, earlier ones folded to one line you can reopen — and while the
agent retries a rate limit or overload the view says "Retrying — …" beside Stop
(both need the galopin update).

### The composer's pills

Inside the prompt box, in the chat's own pill idiom:

- **mode** — the backend's own modes (plan, build, …), listed live rather
  than from a hardcoded set that would drift from what it enforces.
- **model** — the models the session's backend offers.
- **permission** — the **Plan · Ask · Auto · Allow** selector: what this session does
  about a tool call it has no rule for, until you change it. A new session
  starts on **Ask**. It shows what the computer says (never a guess), and a click
  is only reflected once the computer has confirmed it. Nothing is written beside it:
  what the step means and what the computer still holds back is in the shield's
  sheet. On a **subagent**'s view it is disabled, showing its main session's
  setting. It is hidden while the sign-in is stale.
  Beside it a shield button, hidden on a subagent and while the sign-in is
  stale, opens this session's [Permissions dialog](#permissions) and shows the
  exceptions count when there is one.
  What each setting means is under [Permissions](#permissions).

Mode, model and the permission setting apply **to the whole session**, not only to the next message, and stay in force until you switch again.

### Slash commands

Type `/` at the start of the prompt box and a menu opens with the commands
this session can run. It is also the help: what it lists is exactly what
there is. The menu groups them under headings, in this order:

- **Panel** — commands this panel runs itself: `/compact`, `/undo`,
  `/redo`, `/model`, `/mode`, `/effort`, `/new`. Each is listed only when the
  agent's backend can do it. They drive the same routes the pills and the
  transcript use; nothing new runs on the computer.
- **Project** (badge "from this repo") — commands defined in the open
  workspace's repository (`.opencode/command/*.md`). Listed only on a computer
  enrolled with `--allow-project-config`; by default a repo's config is ignored
  (see [A repo's own opencode config](#a-repos-own-opencode-config)). Running
  one is running repository code on your computer; the first run asks (see
  below).
- **Computer** — commands from your user-level or the computer's config.
- **Skills** and **MCP** — when the agent exposes them.

A command whose template expands shell carries a **shell icon** in the menu.
A computer command whose name a panel command already uses is **shadowed**: it
stays in the list, greyed with the reason, and cannot be selected, because the
panel's own command wins.

Type to filter (prefix first, then substring), ↑/↓ to choose, Enter or Tab
to accept. A command that takes arguments shows its placeholder as ghost
text (`/review ‹$ARGUMENTS›`); type the arguments after the name and Enter
sends. A message that begins with a path, such as `/etc/hosts is wrong`, is not a command unless its first word names one, and sends as ordinary text.

**The computer can refuse a command, and says why.** The message names the flag or the file; nothing runs halfway:

| What you see                                                        | Cause                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Needs a setting this computer was not enrolled with" (403)         | the template expands shell (or its shell behaviour is unknown, such as an MCP prompt) and the computer was enrolled with `--no-command-shell`; a command pinned to a non-gateway model without `--allow-free-models`; or a file the command reads through `@path` matches the computer's file deny list |
| "This command changed since you approved it; review it again" (409) | the command's template changed since you reviewed it: the confirmation is asked again                                                                                                                                                                                                                   |
| "no longer listed"                                                  | the computer's list is re-read at run time, so a command that was deleted after the menu opened is refused                                                                                                                                                                                              |
| "The agent is mid-turn. Stop it, or wait for it to finish."         | commands are refused while a turn is running (the send button is hidden then, too)                                                                                                                                                                                                                      |

**The first run of a project command** (or any command that expands shell)
opens a confirmation sheet showing the exact shell snippets it would run and
the files it reads. The template itself never crosses to the chat: the
snippets and a hash of the template are what you confirm against. Accepting
is remembered in this browser, for this computer and this exact version of the command. On another browser, your phone included, you will be asked again. If the definition changes afterwards, the next run is refused until you confirm the new version. The sheet is a speed bump for a user; the computer's
slash-command shell policy is the real veto.

A command cannot move the session out of a more restrictive mode: while the
session is in plan, a command that names the build agent runs under plan
anyway, and a command that would run unsupervised in another agent is
refused.

On a computer whose opencode is too old for slash commands, the menu shows the panel commands only; updating opencode on that computer brings the rest.

### Agent images

When a tool call produces an image, its card shows it inline under "Output":
most often a screenshot from a browser tool such as the Playwright MCP, or an
image the agent read. Only **PNG, JPEG, GIF and WebP** are shown; SVG is never
displayed inline, whatever the computer calls it.

The computer keeps the bytes and the chat fetches each image from it whenever
it is shown; the chat keeps no copy. Before showing one it checks the file's
own header rather than the type the computer claimed, and refuses anything
over 8 MiB or past about 50 megapixels, or that does not match the checksum
the tool listed. At most **8 images are shown per tool call**. When some are
left out, the card says so: _"3 images not shown (too many, too large or not a
supported type)."_ A broken image usually means the computer no longer has it:
an ACP agent keeps images in memory only, so a galopin restart loses them. An
image the agent saved as a file is the file explorer's business, not this.

### Stopping a turn

While a turn is live, the send button's place carries the stop control, exactly
as a chat does. It stays there while a permission card is up, because stopping
a request you do not want to answer is most of the point of it.

### The diff pane

The **diff** control opens the shared side pane — the same frame artifacts open
in — with the session's file changes, rendered by the same diff machinery the
artifact panel uses. The before/after pairs come from the computer; nothing is
reconstructed here.

### Archiving and revoking

Archiving a session or a workspace confirms first, then asks the computer and
redraws that device's subtree from its answer — never an optimistic removal,
because the computer owns the listings. If the archived row was the one open
in the address, the panel navigates away from it.

Revoking a computer tombstones the pairing record: it is refused if it tries
to reconnect, and its live socket (if any) is closed immediately. Re-running
`galopin enroll` mints a **new** computer id — it re-pairs as a fresh
`pending` row, not a resurrection of the revoked one.

A computer the **gateway** refused (a disabled account, or sessions
invalidated since it enrolled) stays listed as **access revoked**, with the
re-enroll command beside it, until you remove it with its bin icon; removing
it only takes it off the list. A refused **token** is not a refused account:
when the gateway refuses the token a computer holds, the chat checks the token
on its own first, and if that token no longer validates (it expired, or the
identity provider revoked it on refresh, as GitLab does) the link is closed
with 4401 and the computer renews and reconnects, with nothing revoked. The
chat gives such a token one minute of grace first, because the computer hands
its new token over on the open link as soon as it refreshes: with an identity
provider that revokes the previous access token on refresh (GitLab), a computer
used to drop offline for about half a minute every 15 minutes, and now stays
connected.

A computer refused for **access groups or capabilities** is neither: the link
is closed with 4404 and the device **stays enrolled** — no re-enroll, no bin
icon. Regaining the group, or a group granting the coding-agents capability,
reconnects it by itself. What you see depends on which one bit:

- outside the required groups: the gateway's join gate refused the account;
- no coding-agents capability: the account may use the chat but not `/code`
  (a _chat-only_ user — the gateway console's Users page badges them **Chat
  only**). The Agents switch is gone from the sidebar and `/code` answers
  "not available for your account"; the chat itself keeps working throughout.

## Delegating work

A session can hand work to others. Four mechanisms, from lightest to heaviest:

| Mechanism                                               | What it is                                                                                                     |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [Subagents](#subagents)                                 | a task inside the session's own turn (opencode's `task` tool), shown as a card in the transcript               |
| [Delegates](#sessions-that-talk-to-sessions)            | a separate session the model starts with `session_spawn`; its answer comes back to the session that started it |
| [Recipes and the committee](#recipes-and-the-committee) | handoff, second opinion and committee: ready-made ways to use delegates                                        |
| [Delegate profiles](#delegate-profiles)                 | which model a delegate runs on, set per computer                                                               |

All of the session-to-session tools are on by default and turned off with
`--no-agent-tools` at enroll.

### Subagents

When the session spawns a subagent, the tool call that spawned it is replaced
in the transcript by a card for that subagent — title, status, from the
computer's own roster. Expanding one fetches its own transcript and renders it
as a nested read-only chat.

Since opencode 2 every subagent runs in the background. The task call returns
the child's session at once, so the parent's turn can end while children work;
the parent then reads idle while the panel's subagent rows say running, waiting
for you or done. When a child goes idle it reports to its parent in a
`<subagent ...>` message, and if the parent is idle that starts a new parent
turn: it is an ordinary turn (events, the cost tag, Needs you), and the
message is an automatic one the panel marks, never something the user typed.
Passing the child's session id to `task` continues the same child. Stop
interrupts the parent only: opencode leaves its children running, so stop a child
from its own row (and a child's report may then start a new parent turn). A
scheduled run is not started while the session still has children working or
waiting for an approval. A computer enrolled with `--no-background-subagents`
(policy: background subagents denied) has no subagent tool at all, since opencode
2 has no foreground form to fall back to. galopin's own `session_spawn` and
committee tools are separate: their reports (ADR 0099) cover only the sessions
they create, never an opencode child, so nothing is reported twice.

**A subagent has no setting of its own: it follows its main session.** Its
rules are the main session's setting and exceptions, under any local `--deny`,
never the computer's own allows. They are applied when the subagent
appears and re-applied to every live subagent whenever you change the main
session's setting or remove an exception, so Deny stops a running child too.
Until they land, the computer starts a subagent from an ask floor rather than
from allow-everything; galopin answers the first turn's asks that the main
session's rules allow (above). On a subagent's
own view the selector shows the main session's setting, disabled (opencode
itself hands a subagent only its parent's _deny_ rules, which is why galopin
sets the rest explicitly).

### Sessions that talk to sessions

A session's model can start another session on the same computer (`session_spawn`),
send a message to one (`session_send`), read what one has said (`session_read`) or
clean up the ones it started (`session_cleanup`).
All are on by default and turned off
with `--no-agent-tools` at enroll (or `galopin policy set --no-agent-tools`
later), which installs no tool into the backend at all. There are five of them (`session_profiles` and `session_committee` are described under [Delegate profiles](#delegate-profiles) and [Recipes and the committee](#recipes-and-the-committee)):

- `session_list` reads the computer's sessions and needs no approval.
- `session_read` returns another session's most recent **user and assistant
  text** as plain text (the last 1 to 50 messages, ten by default, each with its
  role and time). It never returns tool calls or their output, reasoning or
  attachments; a message over 4 KB is cut, and the whole answer is capped at
  32 KB (the oldest messages go first, and the answer says so). It cannot read
  the session that calls it; a subagent of the caller's own tree is allowed.
  Its card shows the **target** and how many messages.
- `session_spawn` starts a new session. Its approval card shows the new
  session's **title**, its **mode** and the **full prompt**.
- `session_send` sends a message to an existing session. Its card shows the
  **target** session, the **full message** and the **hop** (how many agent
  sends deep this chain is).
- `session_cleanup` **stops and deletes** a session the calling session started,
  and by default every session that one started in turn (leaves first, the target
  last). It cannot be undone: a running turn is stopped, then the session and its
  transcript are deleted, because the engines have no archive. It raises **no
  card** inside the caller's own spawn tree, and refuses everything else: the
  calling session itself, the session that started it, a sibling's session, any
  session you started yourself, and any session another computer started. Plan
  refuses it, and so does a local `--deny agents`. Its answer lists what was
  stopped and deleted and what failed (a session whose own delegate could not
  be cleaned up is left in place, so asking again finishes the job), and the
  transcript shows a "Cleaned up" card with the same list. A session an agent
  started on **another computer** is not touched (the relay carries no delete): the
  answer names it as "not cleaned up from here; clean it up there".

Whether a spawn or send asks is decided from the asking session's **effective
rules as galopin composes them** (the agent's, then the session's: the computer's
own rules, what you set for it, and any local `--deny` last), looked up under the names
`session_read`, `session_spawn` and `session_send`:

- **allow** — no card, and the card in the transcript carries an **allowed by
  this computer's rules** badge.
- **deny** — refused.
- **ask, or no rule** — a card, as for any other ask. Nothing you answer on it is
  remembered: it has no "Always", and answering "once" is the only form.
- A blanket `"*": allow` never grants a **read** (otherwise opencode's permissive
  default would let any session read any transcript), but under the session's
  **Allow** word it grants a **spawn or a send**, like any other tool; a blanket
  `"*": deny` refuses them. A transcript can hold secrets, which is why a read
  stays as hard to get as a send.
- On Ask and Auto a send or a read into another workspace asks, as does a send
  past the hop limit or from a subagent. On Allow those calls run without a
  card: Allow never asks, so a card there would answer itself.
- A session can also be **granted** them without a rule: see below. Prompts and messages over 8 KiB
  are refused before any card is raised, so a card never shows a truncated text.
- A chain longer than three messages, sent back and forth, asks at every step
  after the third instead of stopping; the card says why. More than five
  messages, and separately more than five reads, a minute from one session to the
  same target are refused outright.

#### Coordination is not granted per session

An earlier version let a session or a schedule be _granted_ its coordination
tools (`session.grantCoordination`). That is gone: a call's fate follows the
session's step and, on Auto, the **agents** row in Resources → Agents. Plan
refuses, Ask is a card, Allow runs, and on Auto Runs runs it while Reviewer or
You is a card; `session_list` never asks. The op is still accepted by galopin
so an older Cerea does not break, but it records nothing and galopin no longer
offers the `coordinationGrant` capability. Stored grants are ignored.

Questions always wait for a user, and a rule never answers a handoff. An allowed call is not invisible: the badge shows in the sender's transcript and
the computer's audit log records it.

#### Limits

Spawning is bounded so a session cannot fork without end: a spawn chain is at
most two deep (a spawned session can spawn once more, its child cannot), at most
three spawned sessions are live under one root, and a root that has started six
in ten minutes is refused. A spawned session runs in the spawner's own
workspace and inherits its permission word and exceptions,
never more (an Allow spawner makes a child that runs without a card; a
read-only child comes from `mode: "plan"`) — still under any local `--deny`,
which refuses for the child exactly as for the caller. The exceptions are the
"always" answers the user gave the spawner, copied as they are; removing one
from the spawner later does not remove it from children already spawned. In
the sidebar it sits under its spawner, behind a thin connector (a spawned
session whose spawner is in another workspace, or gone, stays a top-level row
with a "spawned by" line).

#### Showing the user a file

The agent tools also include `show_user {path, title?, note?, as?}`: the agent
shows the user a file of its workspace (a page, deck, report, table, diagram,
component, source file, drawing, image or PDF) as a card in the conversation,
which opens beside it ([Showing you
results](code-panel.md#showing-you-results), ADR 0150). The kind comes from the
extension (`html`, `svg`, `markdown`, `csv`, `mermaid` for `.mmd`/`.mermaid`,
`react` for `.jsx`/`.tsx`, `code` for source and text files, `image`, `pdf`,
else `file`); `as` (`slides`, `react`, `mermaid`, `code`, `html`, `markdown`)
overrides it for a text file and is refused for one with binary content (a NUL
byte or invalid UTF-8 in the first 8 KiB) or for an image, PDF, Office file or
archive. It only names the file: the chat reads it from the computer when the
user looks, through the same file operations the explorer uses, so the **Files**
policy and the deny list apply, a path or link that leaves the workspace is
refused, and it needs no approval on any mode (it changes nothing). For a page,
the chat also reads the files the page names by relative path, in the shown
file's folder and below, and inlines them (at most 64 files and 16 MiB read; links
that stay in the workspace are followed; allowed CDN scripts and styles load; ES
module imports inside a script are not followed; the rest is listed as not
loaded). The record carries an optional `view` for mermaid, react, code and
slides, with an old `kind` beside it, so an older Cerea still shows a card. Limits: every text kind up to 2 MiB, images up to
8 MiB, 20 calls a minute per session. It is installed with the other agent tools
(`--no-agent-tools` leaves it out) and advertised in the hello as `showUser`; an
older galopin has none, and one that predates a kind records `file`, which the
chat re-derives from the extension.

Nothing leaves the computer when the file is shown. When the user first opens
the card or the panel, Cerea copies the file with `files.push` (ADR 0150 item 3,
ADR 0152), under the same files policy, deny list and secret-file refusal, and the
ticket's `maxBytes` is the cap of the kind: 2 MiB for text kinds, 8 MiB for images,
30 MiB for PDFs and Office files; a page's own files go as one `files.push` each (at most 64, 16 MiB in
all). Cerea keeps at most 200 copies and 250 MiB per session. A galopin without the
`fileTransfer` capability is never asked, and its files open from the computer as
before. The session sweep lists the machine's sessions (`session.list`, optionally
answering `complete: false` when it was cut) and asks `session.get` before it deletes
anything. See [Showing you results](code-panel.md#showing-you-results).

A user's edit of a Markdown or CSV copy goes the other way with `files.pull` (ADR 0150
item 4): Cerea stores the edited bytes, mints a download ticket and the machine writes them
with `ifRevision` set to the revision the edited version was read at, so a file changed
since answers `conflict` with the revision now on disk and nothing is written. It needs the
`fileTransfer` and `fileWrite` capabilities, the deployment's `CODE_FILE_WRITE_ENABLED`
and the machine's `fileWrite` policy, and a connected machine (a computer that is offline
is refused, nothing is queued). Secret paths are refused by Cerea first and by galopin
again. Only a write that landed becomes a `user` version of the copy (with the revision the
machine answered, which guards the next save).

#### Transcribing and reading documents

`transcribe {path, language?, model?, offset?}` and `extract_document {path, pages?,
model?, offset?}` send one file of the session's workspace to the **gateway** and
return text ([Transcribing and reading documents](code-panel.md#transcribing-and-reading-documents)).
The call is made by galopin itself, not through Cerea, with the credential, billing
group (`x-bill-to`) and usage tag (`x-pystino-tag`) the engine's model traffic uses
(the shim's token), so it is metered to the user and goes through the gateway's
privacy routing.

| Tool               | Gateway route                                                                     | Model                                                                                                                                                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transcribe`       | `POST /v1/audio/transcriptions` (multipart, `verbose_json`)                       | first `kind: transcription` model the user may use (`GET /v1/models?include=transcription`), or `model`                                                                                                                                 |
| `extract_document` | `POST /v1/ocr` (a `data:` URI; `pages` 0-based when the reader takes a selection) | the deployment's local reader, else the first `kind: ocr` model (`?include=ocr`), or `model`; an Office file or e-book only a local reader; a failing OCR model falls back to the local reader for a PDF, never after a privacy refusal |

Limits: documents 30 MB, recordings 25 MB, 10 calls a minute per session, and at
most 40 KB of text per call (a recent result is kept in memory for 30 minutes so
`offset` reads the next part without a second, billed call). The path is guarded
like `show_user`'s (`os.Root`, deny list also through a link, `.git`), and a
`.env`, `.envrc` or credential-store file, or a link to one, is refused on every
mode. **Permission class:** `tools` (ADR 0107; like `connector_call`): Plan and a
local `--deny tools` refuse, Ask raises a card naming the file and the reader,
Allow runs, Auto runs when its map says tools run; a call whose own arguments carry
a local secret's value is a card on Ask and Auto (C73). Advertised in the hello as
`gatewayTools`; installed with the other agent tools (`--no-agent-tools` leaves them
out); an older galopin has none.

#### Scheduling work

The agent tools include four for the owner's **scheduled actions** (see
[Scheduled actions](code-panel.md#scheduled-actions)): `schedule_list`,
`schedule_create`, `schedule_update` and `schedule_delete`. They reach Cerea
over the computer link as `call` frames (PROTOCOL.md §5) and act as the
computer's owner, only on schedules that run on this computer. They need a Cerea
that advertises `features.machineCalls: ["schedule"]` in its welcome; against an
older one each tool answers that this Cerea does not support schedules from
agents.

Whether a call asks is the permission key **`schedule`** (a local `--deny agents`
refuses all three tools):

- `schedule_list` never asks.
- `schedule_create` follows the session's word like any tool: **Allow covers
  it**, Ask raises a card, Deny refuses. Except in a scheduled run (a session a
  schedule started or used, or one of its subagents): there it raises a card on
  Ask and Auto, the guard against a schedule multiplying itself; on Allow the
  ask is auto-answered once and the create runs, as every Allow call does.
- `schedule_update` that only pauses, or `schedule_delete`, of the schedule the
  session is a run of: no card ("stop when you are done").
- Any other update or delete asks on Ask and Auto (a schedule's Allow runs as Auto); on Allow nothing asks.
- A local deny of the agents class wins over all of the above.

The card shows the whole schedule (name, timetable, timezone, workspace,
session, agent mode (`plan` or `build`, default `build`), permission mode, coordination and the full prompt), the changed fields for an
update, the name for a delete.

Cerea then holds every call to its own rules, whatever the card said: the store's
(15-minute floor, per-user cap, timezone, `CHAT_SCHEDULES_ENABLED`); a
permission mode no looser than the calling session's own and coordination no
wider than its grant; at most five running agent-made schedules per computer;
at most ten changes per computer per hour (a pause or a delete is never refused).
Each change is in the `/code` audit trail with the calling session, and the
Schedules list shows the schedule as **Created by an agent in ‹session›**.

#### Steering

A message that arrives while the target is mid-turn is folded into that turn as
steering; to an idle target it starts a turn. The message reaches the target
marked as coming from another agent session, and the target's transcript shows
it as a distinct "From agent" bubble with a link back to the sender. The same
steering applies to your own messages: with a turn running, the composer's
**Send** sits beside **Stop** (its chevron is stop-and-send), and slash
commands are still refused mid-turn. A steering message you send does not vanish
while the agent finishes its step: it shows above the composer as **Waiting for the
agent to finish**, with a cancel button, and becomes a normal message in the
transcript the moment the agent takes it. Cancelling it before then withdraws it
for good; a reload keeps it listed.

What this means, plainly: where a computer's rules allow `session_send` (or a
session was granted it), a
session can message others in its workspace without you seeing a card. The cost
is noise and one agent's text steering another's context, bounded by the hop and
rate limits and visible in the badges and the audit log. A computer that leaves
these two on ask, which is the default, shows a card for every one.

#### What these gates do not cover

An approved shell command can do anything you can on that computer (opencode's
server password sits in its process environment, readable by same-user
processes); the coordination gates constrain the model's tools, not an approved
shell.

### Sessions on other computers

An agent can reach a session on **another computer of the same user**, through
Cerea: `session_list` also lists the user's other computers' sessions (each row
has a `target` like `<computerId>:<sessionId>`, and `computers: true` adds the
computers and their workspaces), `session_read` and `session_send` take that
`target`, and `session_spawn` takes a `computer` and a `workspaceId` together.
It is on by default, with a switch for each user (Resources, Agents, "Let my
agents talk to my other computers") and a veto on each computer
(`galopin policy set --no-relayed-coordination`).

- **Every use is a card.** Whatever the session's word (Ask, Allow, Auto), the
  card names the other computer, workspace, session and its word, shows the
  message (cut at 600 characters, with "Show all") or a spawn's whole prompt, and
  offers Allow once and Reject only: there is no "always" for another computer,
  and the Auto reviewer never decides one. Plan refuses. Listing is the one free
  call: titles and states only.
- **Cerea checks, not only the agent.** The user's answer in Cerea (on /code, in
  chat or from the notification) is what lets the call through; an answer given on
  the computer itself does not. Cerea reads every name itself and refuses the call
  if anything it was approved for has changed.
- **The other computer labels it.** A message arrives as a peer message: the
  transcript says it is from an agent on another computer and that the user
  approved sending it, and the other computer's own permissions are unchanged. A
  session started this way begins on Ask, with none of the sender's "always"
  answers, and does not report back.
- **Limits.** 8 KiB per message, a hop limit of 3 across computers (kept by Cerea,
  so a computer cannot lower it), five sends or reads a minute per session pair,
  30 requests a minute per computer, and caps on cards waiting for an answer.
  Every use is in the audit trail without its content.
- **One chat server.** It needs the single chat replica the computer links already
  assume. An offline computer is an error ("<name> is offline; nothing was sent."),
  never queued. An older computer, or an older Cerea, keeps the local tools only.

The wire contract is [PROTOCOL.md section 11](https://github.com/paoloviviani/Cerea/blob/main/agent/PROTOCOL.md).

### Delegate profiles

A **profile** is a name and a model, and nothing else. It answers one question
for a delegate: which model does it run on? A computer has up to 32 profiles and
at most one **default**. Profiles belong to the computer, not to your account or
to a workspace, because the models a computer offers are its own.

**Setting them up.** On the computer's row in the Agents sidebar, open the
**···** menu (**Computer settings**) and choose **Profiles**. The **Delegate
profiles** dialog lists one row per profile:

- **Default**: the radio button that marks the profile used when none is named.
- **Name**: 1 to 32 characters, lowercase letters, digits, `_` and `-`.
- **Model**: one of the models that computer offers for sessions (the gateway's
  models, plus others only if the computer allows models from elsewhere).

**Add profile** adds a row, the bin icon removes one, and **Save** replaces the
computer's whole set. The computer checks it and the dialog then shows what the
computer stored, not what you typed; a refusal says why and nothing is written.
The dialog is read-only, with the reason, when the computer is offline, was
enrolled with `--no-agent-tools` (there are no profiles without the tools), or
runs a galopin too old to have them (update it, see
[Updating galopin](#updating-galopin)). Only the computer's owner can open it.

**How delegation uses them.** `session_spawn` and `session_committee` take an
optional profile name:

- a name runs the delegate on that profile's model;
- no name (or an empty one) uses the **default** profile's model;
- with no default, or no profiles at all, the delegate runs on its spawner's own
  model, as before.

An unknown name, or a model the computer no longer offers, refuses the spawn
before anything starts, and the refusal lists the profiles there are. The model
can list them itself with `session_profiles`, which needs no approval.

**A model is not a permission.** A profile changes which brain a delegate runs
on and nothing about what it may do: its permission word and
"always" answers come from its spawner as ever, any local deny and the computer's rules
still apply, and the approval card is the same one. For **read-only
delegation** use the `plan` mode, not a profile: `session_spawn` and
`session_committee` take a `mode`, and a delegate started in `plan` can read and
look around but every call that would change something is refused.

**Where they are kept.** In `profiles.json` in the computer's state directory
(see [The state directory](#the-state-directory)), written by galopin and read at
every use, so a saved change applies to the next spawn without a restart:

```json
{
	"default": "fast",
	"profiles": { "fast": { "model": "pystino/small" }, "deep": { "model": "pystino/large" } }
}
```

The menu is the way to edit it. An older file, from before profiles were just a
name and a model (it had built-in `worker`, `reviewer` and `explorer` entries,
modes and notes), is read gracefully: each entry that has a model keeps it, and
the file is rewritten in the new shape at the next save.

### Recipes and the committee

Three ready-made ways to use delegates. The first two are guidance galopin's
[delegation skill](#the-delegation-skill) gives the model, built from
`session_spawn` and report-back; only the committee needs a tool of its own.

- **Handoff.** The whole job goes to one delegate with a full brief, using the
  default profile or the one you name. The spawning session tells you where it
  is running and **ends its turn**; the delegate's report arrives in the
  spawner's transcript by itself. Use it to pass off a long or separate job and
  free the chat.
- **Second opinion.** A fresh reader checks what the session did or concluded: a
  delegate started in **plan** mode (so it can read but not change anything),
  briefed with the question and the work to check, optionally on a profile with a
  different model when you want a different brain. The session weighs the report
  against its own view and tells you where they differ. It is for when the
  stakes or the doubt justify a second reader, not for every answer.
- **Committee.** Several delegates answer the same question independently.
  `session_committee {title, question, profiles}` takes **2 to 3 members**, each
  a profile name (or `""` for the default; vary them for different models), an
  optional `mode` for all of them (`plan` for read-only members) and an optional
  `timeoutMinutes` (1 to 60, 15 by default). The tool returns at once. galopin
  gathers the reports and sends the spawner **one** message, _Committee "title":
  k of N members answered_, followed by each member's report, once every member
  has reported or the time is up; a member still working is named, and its late
  report arrives on its own afterwards. The model is expected to lay out where
  the answers agree and differ rather than average them.

A committee goes through the very same checks as `session_spawn`: the same
permission key and grant, one approval card per member under Ask (naming
the committee), Plan refuses it, and the live-delegate limit (three under one
root) applies. It is **all or nothing against the limits**: if depth, live
sessions or the spawn rate would cut it short, nothing starts, and a declined
card stops the rest. It costs one delegate per member, so it suits questions
that merit that.

### Coordination tools over MCP

opencode gets galopin's coordination tools (`session_list`, `session_read`,
`session_spawn`, `session_send`, `session_cleanup`, `session_profiles`, `session_committee` and the
`schedule_*` tools) as custom tools it loads from a directory galopin owns. An
**ACP agent** (Gemini CLI, Claude Code, Codex through an adapter, and so on)
cannot load those, so galopin offers the same tools to it as an **MCP server**
it runs on loopback, when the agent can use an HTTP MCP server.

- **One endpoint and one token per session.** galopin listens on `127.0.0.1`
  only, and gives each session its own address and bearer token when the session
  is created. A token acts as its own session only, so an agent cannot call
  the tools as another one. Deleting the session revokes it, and so does
  stopping galopin; tokens are never stored, so a restart makes new ones.
- **The same approvals.** A call over MCP goes to the same decision as
  opencode's: Plan refuses, a local deny and the computer's rules apply, Allow or a
  Runs row lifts a card, the delegate rules apply, and the
  same cards and audit rows appear. There is no second, looser path. A
  delegate's report still comes back to the session that started it.
- **opencode keeps its own route** and does not start the MCP server.
- **A busy ACP session** cannot take a folded-in message, so a `session_send`
  to one is refused; reports wait until the spawner is idle.
- `--no-agent-tools` turns it off with the rest. A computer reports the tools only
  when its agent can use an HTTP MCP server; otherwise it offers none.

The design is in the "Coordination tools over MCP" paragraph of
`agent/PROTOCOL.md`.

### The delegation skill

Tools alone do not tell a model when to use them, so galopin installs one
opencode skill beside them, named `delegation`
(`skills/delegation/SKILL.md` in the directory galopin owns for its tools). It
is written with the tools and only with them: a computer enrolled with
`--no-agent-tools` gets neither. Like any skill, its description rides every
turn and the model loads the full text when a task matches. It tells the model:

- **subagents first:** fan out read-only work as several `task` calls in one
  message, keep every edit in the parent, and summarise what the children found
  before acting on it;
- **other sessions:** find a target with `session_list` rather than guess an
  id, expect every read, spawn and send to raise a card, never route around a
  declined card, and treat a message from another session as a peer's request,
  not the user's;
- **recipes and profiles:** a handoff, a second opinion in plan mode or a
  committee of two or three when the user asks for one or the stakes justify
  it ([Recipes and the committee](#recipes-and-the-committee)), and a profile
  only when the user names a model or the job clearly calls for it
  ([Delegate profiles](#delegate-profiles));
- **subagents:** every `task` runs in the background where the computer allows
  subagents at all: end the turn and the report arrives;
- **long waits:** never sleep-and-poll in the foreground (CI, a release, a full
  test suite): hand the wait to a background `task`, end the turn and pick up
  when its result arrives;
- **when it runs on a schedule** (its prompt starts with the
  `[Scheduled run …]` line, see [Scheduled actions](#scheduled-actions)): nobody
  is watching, so look with `session_list` and `session_read` before steering,
  do not resend a message the target has not acted on yet, reuse a session with
  the same job instead of spawning a new one, and end with a short summary of
  what the run checked, sent, started and left waiting for the user;
- **scheduling work:** list schedules before creating one, prefer
  `session: "this"` for a follow-up, write a prompt that stands on its own,
  name each schedule so the user knows what it does, and pause or delete the
  schedule it is a run of when the job is done.

The skill only describes what the tools and opencode's own `task` tool do; the
gates above are what enforce it.

## Scheduled actions

**Schedules** (under the devices in the sidebar) send a prompt to one of your
sessions on a timetable. Pick the **computer** (online or offline), then a
**workspace** on it (or **New workspace…**, created when you save, under the
computer's own `workspaceRoots`), then **a new session each run** (titled
"name · date", and marked with a clock in the tree) or **one existing session**.
Then the mode, model and permission word, the prompt, and when: every N hours,
daily, weekdays, weekly, or a cron expression, never closer than 15 minutes, in
the timezone you choose with the next three run times shown as you edit. "Schedule
this…" in a session's ⋯ menu starts the editor on that computer, workspace and
session.

- **The computer pays.** Cerea only sends the prompt over the link you already
  have; the run uses the computer's own credential and policy, and a local
  `--deny` still refuses what it names.
- **Ask stalls.** Nobody is watching a scheduled run. On Ask it stops at its
  first approval and waits; the card is in the **Needs-you inbox**. Pick Allow
  for work that must finish unattended (a key your computer caps at Ask still asks).
  For "always this session", the word is set on that session each run and stays.
- **The agent knows it is a scheduled run.** Each prompt arrives with one line
  above what you wrote: `[Scheduled run of "<name>", <timetable> (<timezone>);
previous run <3 h ago | none>; coordination: <granted tools | none>]`. The
  [delegation skill](#the-delegation-skill) tells the agent what to do with it.
- **Missed runs.** Computer offline: recorded as missed, not queued. Previous
  run's session still working (or waiting on an approval): skipped. Chat down:
  one late run is made up only if it is under half the interval late (at most an
  hour), otherwise recorded as missed. The workspace or session is gone:
  the run fails with that reason, and three failures in a row switch the schedule
  off. A revoked computer switches its schedules off at once.
- **History.** Every occurrence is a row in the schedule's history, with why, and
  a link to the session it reached. **Run now** fires one run immediately (the
  skip rule applies).

## Installing and running galopin

### Getting the binary

**From your deployment (the usual way).** Every Cerea image builds the four
binaries from `agent/` and serves them itself, with no sign-in needed, so
nothing has to be published anywhere. On the computer:

```sh
curl -fsSL "$CEREA_BASE_URL/galopin/install.sh" | sh
```

(The `/code` pairing dialog shows this command with your addresses filled in.) The script picks the binary for this OS and CPU
(Linux or macOS, amd64 or arm64), downloads it and `SHA256SUMS` from the same
origin, **refuses to install on a checksum mismatch**, installs to
`~/.local/bin/galopin` (`GALOPIN_INSTALL_DIR` overrides), clears macOS's
quarantine flag, and prints the `galopin enroll` command for this
deployment. It needs `curl` or `wget`, and `sha256sum` or `shasum`.

The same files are there to fetch by hand (the pairing dialog's "Download
manually" lists them): `<base>/galopin/galopin-<os>-<arch>`,
`<base>/galopin/SHA256SUMS` and `<base>/galopin/version`. Nothing else under
that path is served. The binaries are revalidated on every use (ETag), so a
cache in between never pairs an old binary with a new checksum file.

**Building it yourself** needs Go 1.24+ and nothing else:

```bash
agent/packaging/build-dist.sh ~/galopin-dist
```

It writes static binaries (CGO off, so each one runs on any computer of its
OS/architecture), plus a manifest:

| File                                                                    | What                                                                        |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `galopin-linux-amd64`, `-linux-arm64`, `-darwin-amd64`, `-darwin-arm64` | the binary                                                                  |
| `REVISION`                                                              | the Cerea commit it was built from (`-dirty` if `agent/` had local changes) |
| `SHA256SUMS`                                                            | for `sha256sum -c SHA256SUMS` (macOS: `shasum -a 256 -c SHA256SUMS`)        |
| `galopin.service`, `org.cerea.galopin.plist`                            | the user-service files below, from `agent/packaging/`                       |

Use this for a computer that cannot reach the deployment, or to build from
a checkout you changed; anyone with Go can also run `go build -o galopin .`
in `agent/`.

### Installing on a computer (Linux or macOS)

**Prerequisite:** `opencode` on the PATH, at the release galopin is tested
against (currently 2.3.0; the one place it is written is
`agent/packaging/opencode-version`): `npm i -g @opencode/cli@2.5.1` (the opencode 2 package: `opencode-ai` is the 1.x line), or the pairing dialog's **Install opencode**
option, which has the served installer download that release and verify its
sha256 (recorded in `agent/packaging/opencode-sha256`) before installing it. A newer
opencode usually works, but it can change something galopin relies on; a daily
CI job runs galopin's real-opencode suite against each new release
(`agent/README.md`, "opencode releases"). `galopin run` supervises
`opencode serve`, and it is the only runtime dependency. opencode is a
separate open-source project (MIT licence) installed from its own
installer; Cerea does not redistribute it and is not affiliated with it.

**Upgrading opencode.** Upgrades within opencode 2 keep session history, and
galopin's own per-session state (mode, model, Deny / Ask / Allow, exceptions,
spawn marks) keeps applying: it is keyed on session ids and galopin's own files,
never on anything an opencode release changes (an integration test makes a
session under an earlier 2.x and opens it under the installed one). From 1.x it
is a reinstall: session history from 1.x may not carry over, so back up
`~/.local/share/opencode/opencode.db` first if you want to keep it.

With the installer above, skip to `enroll`. From a build of your own:

```sh
install -d ~/.local/bin
install -m 0755 galopin-darwin-arm64 ~/.local/bin/galopin   # the file for this OS/arch
xattr -d com.apple.quarantine ~/.local/bin/galopin 2>/dev/null || true   # macOS only

~/.local/bin/galopin enroll --cerea "$CEREA_BASE_URL"
~/.local/bin/galopin run
```

`enroll` asks your Cerea (`GET /galopin/enroll.json`: the OIDC issuer, the
gateway and the machine client id, public facts only) for what you did not pass,
and prompts only if it cannot be asked. Flags still win, and a re-enroll keeps
what is recorded. A galopin older than this release needs `--issuer`, `--gateway`
(and `--client-id` for a deployment with its own machine client) spelled out; the
**Pair a computer** dialog shows that form under "Using an older galopin?".

`enroll` opens your browser to sign in (or prints a link and code to open on any device, your phone included), asks which billing group to use if you have several, and writes two files: the opencode config, by default
`<config-dir>/galopin/opencode.json` (beside the credential, whatever directory
you ran `enroll` from; `--output` moves it), and a
refresh credential (mode 0600, default `<config-dir>/galopin/credentials.json`,
where `<config-dir>` is `~/.config` on Linux and `~/Library/Application
Support` on macOS). `enroll` records the opencode config's absolute path in
the credential file, and `run` finds it there and hands it to opencode, so
neither command needs a path. `run` then supervises opencode and dials out to the
chat. Open the sidebar's **Agents** panel: the computer is listed as **Pending** until you confirm it with the green check (**Confirm this computer**).

| Flag             | When                                                                                                                                                                                                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--cerea …/chat` | always include `/chat` when the chat is served there. The computer dials `<cerea>/api/v2/code/machine`, and without the base path it reaches the gateway instead                                                                                                                                                                               |
| `--output PATH`  | where the opencode config goes (default `<config-dir>/galopin/opencode.json`). The file is **replaced whole**: `enroll` asks before replacing an existing one, and `--yes` skips the question. Its absolute path is recorded, so `run` finds it. Never point it at your own `~/.config/opencode/opencode.json` unless you mean to replace that |
| `--device`       | force the device flow, which prints a URL and a code to open on any other device (the bundled Authelia's `opencode-enrollment` client allows it). Without a flag, `enroll` picks the loopback sign-in in the local browser when there is a display, and the device flow when there is none. `--loopback` forces the browser                    |
| the policy flags | `--no-terminal`, `--deny CLASS`, `--allow-free-models`, `--workspace-root PATH` and the rest are the computer's own vetoes, fixed at enroll time, and all of them are in the pairing dialog: see [The computer policy](#the-computer-policy)                                                                                                   |

#### With GitLab as the identity provider

GitLab mints its own application ids, so the default computer client
`opencode-enrollment` cannot exist there. Signing in with it ends on GitLab's
page with _Client authentication failed due to unknown client_. Set it up
once:

1. On GitLab, add an application for agent computers: **not confidential**
   (galopin has no secret), scopes `openid profile email`, the device
   authorization grant enabled, and redirect URI `http://127.0.0.1/callback`
   (used only by the browser flow on a laptop).
2. In the kit's `.env`, set `OIDC_MACHINE_CLIENT_ID` (or run `./configure --machine-client-id`) to that application's
   **Application ID**, then `docker compose up -d`. The gateway then accepts
   the computer's tokens, and the pairing dialog prints `--client-id` with it.
3. Enroll with the dialog's command, or by hand with
   `--client-id <Application ID>`.

GitLab's access tokens are opaque, not JWTs, so neither the chat nor the
gateway can check their signature. Both ask GitLab instead, at its
`/oauth/token/info`, with the token itself: it must belong to the computer
application and expire. The chat does this when a computer connects (from
0.10.14; before, a GitLab computer's link was refused with HTTP 401 right
after a successful enroll), and the gateway on every `/v1` call (Pystino 0.4.2).

GitLab's discovery lists the device grant but does not advertise its device
endpoint. galopin uses `<issuer>/oauth/authorize_device`, GitLab's, and says
so (`note: the identity provider does not advertise a device endpoint; using
…`); a headless box needs no `--loopback`. A GitLab application accepts only
the redirect URIs registered on it exactly, and galopin's loopback sign-in uses an
ephemeral port, so on GitLab `enroll` uses the device flow **even on a computer
with a browser** (`--loopback` still forces the browser flow); `./configure` sets
`OIDC_MACHINE_FLOW='device'` for a GitLab issuer, and `--check` warns when it is
`auto` or `loopback`. For any other provider that leaves the endpoint out, name
it with `--device-endpoint URL`.

A computer enrolled before `enroll` recorded the path has no `opencode_config` in
its credential file, and `run` says so on stderr: the supervised opencode may
have no pystino provider, so the panel reports that the daemon lists no models.
Re-run `enroll`, or pass `run --opencode-config PATH` with the opencode.json
`enroll` wrote.

If `enroll` warns that model discovery failed, no model is available to you
yet. Ask your administrator to grant your group one, then run
`galopin models refresh` — or just restart `run`, which re-discovers the
gateway's models at every start. Neither re-enrolls, so the computer id stays.

### Running galopin in a container

`ghcr.io/paoloviviani/galopin:<version>` is galopin with the pinned opencode in a
development container, for a computer you can throw away: an agent that may
install packages and run builds without touching your own machine. It is the
same galopin, so nothing changes in the chat or the gateway. The image is built
from `agent/Dockerfile` and published with each Cerea release, with the same
version as the chat (`cerea:X.Y.Z` goes with `galopin:X.Y.Z`); `edge` follows
`main`. It is a multi-arch image: `linux/amd64` and `linux/arm64`, so it runs natively
on Intel and AMD machines and on ARM ones (Apple-silicon Macs, Raspberry Pi, Graviton);
your container tool pulls the right one.

It holds, besides galopin and opencode: Python 3 (`pip`, `venv`, `uv`), Node
(`npm`, `pnpm`), `gcc`, `g++` and `make`, `git`, `gh`, `ssh`, `rg` and `jq`. It runs
as an ordinary user (uid 1000, home `/home/galopin`), with no `sudo`, and the
working directory is `/workspace`.

**The command the dialog prints.** The **Pair a computer** dialog's **In a Docker
container** switch prints one `docker run` that enrolls and runs. Everything after
`start` is the list of `galopin enroll` flags, taken as written (no splitting, so
a path with spaces or a `*` arrives as one argument), then the agent runs:

```sh
docker run -it --rm \
  --hostname sandbox \
  -v "$PWD":/workspace \
  ghcr.io/paoloviviani/galopin:<version> \
  start \
  --issuer 'https://cerea.example.org/authelia' \
  --gateway 'https://cerea.example.org' \
  --cerea 'https://cerea.example.org/chat' \
  --default-group
```

The image tag is the version of the Cerea that shows the dialog (`cerea:X.Y.Z`
goes with `galopin:X.Y.Z`), so the command works once a release has published
that image; `edge` (the newest `main`) is the stand-in until then, but only an
`edge` built after the `start ARGS` form was added understands it. The flags are
the dialog's own, so they match what the same options print for a computer; the
install step is left out, and the engine is always opencode. `--hostname` is the
computer's name in the Agents panel (the dialog's **Computer name**, made of
lower-case letters, digits and hyphens). With **Keep the pairing across
restarts** ticked the dialog adds `-v galopin-<name>:/home/galopin`, described
below. `start` with no flags keeps its older behaviour, in the next paragraphs.
`start ARGS` on a home that is already enrolled asks before `enroll` replaces the
pairing.

**macOS with Apple's `container` CLI.** On an Apple-silicon Mac the image runs natively
(arm64) in Docker Desktop or in Apple's [`container`](https://github.com/apple/container)
tool, which needs no Docker. Start its service once, then use the same `run` with
`container` in place of `docker`:

```sh
container system start
container run -it --rm --name sandbox \
  -v "$PWD":/workspace \
  ghcr.io/paoloviviani/galopin:<version> \
  start --issuer ... --gateway ... --cerea ... --default-group
```

Use the flags the dialog printed. `container` has no `--hostname` flag; `--name` sets the
computer's name (the container's name is its hostname). To keep the pairing, create a
named volume once (`container volume create galopin-home`) and add
`-v galopin-home:/home/galopin`; the container is the same one, so everything under
"Keep the pairing across restarts" applies, with `container volume rm` to forget it.

**Enroll inside.** With nothing else set (a plain `docker run ... galopin:<version>`) you get a shell. The container has no
browser, so `galopin enroll` signs in with the device code: it prints a link and
a code to open on any device. Paste the commands from the **Pair a computer**
dialog, leaving out the install line:

```sh
galopin enroll --issuer "$OIDC_ISSUER" --gateway "$GATEWAY_BASE_URL" --cerea "$CEREA_BASE_URL"
galopin run
```

Then confirm the computer in the panel and add `/workspace` as a workspace, as
for any computer. The computer's name is the container's hostname, so give it a
`--hostname` you will recognise (the default is a random id).

**Enroll from the environment.** Give the container the addresses and it enrolls
and runs on its own:

```sh
docker run -it --rm --hostname sandbox -v "$PWD":/workspace \
  -e GATEWAY_BASE_URL=https://cerea.example.org \
  ghcr.io/paoloviviani/galopin:<version>
```

| Variable              | Meaning                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `GATEWAY_BASE_URL`    | The gateway origin: the kit's `PUBLIC_ORIGIN`. Setting it is what starts the automatic enroll                             |
| `CEREA_BASE_URL`      | The chat's address. Default `$GATEWAY_BASE_URL/chat`, the kit's layout; set it for a chat on another host                 |
| `OIDC_ISSUER`         | The sign-in issuer. Default `$GATEWAY_BASE_URL/authelia`, the kit's bundled Authelia; set it for your own IdP             |
| `GALOPIN_ENROLL_ARGS` | Any other `galopin enroll` options, split on spaces with no quoting: `--client-id my-id --group research --default-group` |
| `GALOPIN_RUN_ARGS`    | Any other `galopin run` options, split the same way                                                                       |

Keep `-it` on the first run: enroll prints its code there and may ask for a
billing group (or pass `--group` in `GALOPIN_ENROLL_ARGS`). With `-d`, read the
code with `docker logs`.

**Keep the pairing across restarts.** Everything galopin keeps (the enrollment,
opencode's data, `gh` and git settings, packages installed with `pip --user` or
`npm -g`) is under `/home/galopin`, so a container started with
`--rm` loses it all. To keep it, mount a named volume there:

```sh
docker run -it --rm -v galopin-home:/home/galopin -v "$PWD":/workspace \
  ghcr.io/paoloviviani/galopin:<version>
```

A container that finds itself enrolled starts the agent straight away, with no
enroll and no environment. That is how to restart a container the dialog's command
paired with the volume: run the same command **without `start` and the flags**
(keeping the `-v` lines), because an enrolled home starts the agent by itself. To get a shell instead, name the command:
`docker run -it --rm -v galopin-home:/home/galopin ghcr.io/paoloviviani/galopin:<version> bash`.
Any command you give replaces the default, so `... galopin enroll ...` and
`... galopin auth status` work too. Delete the volume
(`docker volume rm galopin-home`) to forget the pairing. Update by pulling the new
image; the volume keeps its pairing.

**Disposable means the panel remembers.** A container run with `--rm` and no
volume leaves its computer in the Agents panel: remove it there ([Removing a
computer](#removing-a-computer)).

For `gh`, pass a token (`-e GH_TOKEN`) or run `gh auth login` inside, and `gh auth
setup-git` so `git push` uses it. Bind-mounted projects owned by another user are
accepted by git (`safe.directory` is open in the image), and files the agent
writes there are owned by uid 1000.

### Updating galopin

Re-run the install line, the same one the **Pair a computer** dialog prints:

```sh
curl -fsSL "$CEREA_BASE_URL/galopin/install.sh" | sh
```

It replaces `~/.local/bin/galopin` with the build your deployment serves
(checked against its `SHA256SUMS`), and **nothing is re-enrolled**: the computer
keeps its id, its credential, its policy and its pairing. Then restart `galopin
run` so it runs the new binary: `systemctl --user restart galopin` on Linux, or
stop and start the `run` you started by hand. On macOS,
`launchctl kickstart -k gui/$(id -u)/org.cerea.galopin`.

`install.sh --upgrade` (or `galopin upgrade`) does the whole update in one step: it
stops galopin, backs up its state and opencode's database, installs the new galopin
and the pinned engine, and restarts it; see
[Upgrading galopin](agent-machines.md#upgrading-galopin).

Updating the deployment is what makes a newer galopin available, so a computer
that was paired long ago gets new features (delegate profiles, the committee,
the MCP tools) only after this. A panel feature that needs it says so ("update
galopin on that computer"). Re-enroll only to change the computer's own policy
(loosening needs it) or to recover a revoked computer.

### Using opencode yourself: `galopin launch opencode`

```sh
galopin launch opencode [--opencode PATH] [--port PORT] [-- opencode arguments…]
```

Starts your own interactive opencode, in the current directory, set up the way
galopin sets up the one it supervises, but **without dialing Cerea**: no
pairing, no computer link, nothing in the Agents panel. It uses

- the `opencode.json` `enroll` wrote (as `OPENCODE_CONFIG`), so the same
  gateway provider and models;
- the same local proxy, so the same refreshed credential and billing group.
  A `run` or `serve` already listening on the shim port is reused; otherwise
  galopin starts the proxy for as long as this opencode runs and stops it when
  it exits (never two on one port);
- the computer's project-config setting (`--allow-project-config`; off by
  default, in which case opencode starts with `--pure`), and a private
  `TMPDIR` of its own, so it never disturbs a running `galopin run`.

Everything after `--` goes to opencode untouched, and galopin exits with
opencode's exit code; SIGINT, SIGTERM and SIGHUP are forwarded. A computer that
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
Plan/Ask/Auto, no review log)`. opencode is given the "everything asks"
permission floor, so every tool call asks you, in the terminal. What cannot
apply is anything that needs galopin to answer for you: the refusal of
galopin's own state and credentials, the Plan/Ask/Auto selector, the delegated
permissions and the review log. Treat it as opencode with the gateway wired in.
`launch` also starts goose, Mistral Vibe and Claude Code, below.

#### What the four have in common

The launched tool (opencode included) is given a random **per-launch secret** for
the proxy, never this computer's long-lived one: tools pass their environment on
to the shell commands, hooks and MCP servers they start. For opencode it replaces
the provider key in the config-content layer (above every file), so enroll's
`opencode.json` is not touched. A proxy that galopin starts for the launch
accepts the secret until the tool exits; a `galopin run` or `serve` that is
already listening takes it by a local registration (made with the long-lived
secret, after the proxy answered a challenge that sends it no secret) and forgets
it at exit, or when the launching galopin process is gone (a killed launcher),
whichever is first. A proxy holds at most 256 registrations. If the running
proxy is from an older galopin (before this feature), the launch stops and says
to restart it (`systemctl --user restart galopin` for the service, or stop it and
re-run `galopin run`): it never falls back to sending the long-lived secret.
The proxy drops every credential header a tool sends of its own (`X-Api-Key`,
`Anthropic-Api-Key`, `Api-Key`, `Cookie`, ...), so a key from the tool's own
settings never reaches the gateway. `--model` is used as given (no discovery;
a name the gateway does not know fails at the first request), the same for
all three. Each tool gets a private `TMPDIR` inside a per-launch directory
(`<tool>-launch-<pid>`), removed at exit; the next launch removes the leftovers
of one that was killed.

#### `galopin launch goose`

```sh
galopin launch goose [--goose PATH] [--model ID] [-- goose arguments…]
```

Runs `goose session` (or your arguments) wired through the same local proxy.
galopin builds a **temporary** goose config directory (`GOOSE_PATH_ROOT`) from
the same generation the supervised goose uses: the `galopin` provider (the
gateway's chat models, the proxy's secret as a header), the default model (the
first chat model, or `--model`), approve mode (goose asks before each tool
call, in the terminal), keyring and telemetry off, and the
[Cerea connectors](#connectors-in-a-launched-tool) extension. It is removed when goose
exits. **Untouched:** your own goose config, extensions, custom providers and
keys (nothing is read from them either, so your extensions are not loaded); your
session store is linked, so `goose session --resume` sees your history. `GOOSE_*`
and other providers' variables are stripped. Binary: `--goose`, then the copy
galopin installed (or `GALOPIN_GOOSE_BIN`), then `goose` on PATH; a different
version than the tested one only warns. **Does not apply:** galopin's protected
paths, Plan/Ask/Auto, the review log.

#### `galopin launch vibe`

```sh
galopin launch vibe [--vibe PATH] [--model ID] [-- vibe arguments…]
```

Runs Mistral Vibe with a **temporary** `VIBE_HOME` holding the supervised
engine's config: only the gateway's models (Vibe's own Mistral models are not
offered), the chosen one active (`--model`, else the first chat model),
telemetry, update checks and the model catalogue off, every file and shell tool
asking first, auto-approve refused. **Untouched:** your own `~/.vibe` (config,
trusted folders, API key, sessions), which is neither read nor written; so Vibe's
sessions from a launch are not kept, and its trust prompt for a project appears
each time. `VIBE_*` and provider keys are stripped. Binary: `--vibe`, then `vibe`
on PATH, then the copy galopin installed. **Does not apply:** protected paths,
Plan/Ask/Auto, the review log.

#### `galopin launch claude`

```sh
galopin launch claude [--claude PATH] [--model ID] [--small-model ID] [-- claude arguments…]
```

Runs Claude Code against the gateway's Anthropic Messages endpoint (`/v1/messages`)
through the proxy. It sets `ANTHROPIC_BASE_URL` (the proxy) and
`ANTHROPIC_AUTH_TOKEN` (the proxy's secret: Claude Code never holds the gateway
credential, the proxy adds it and the billing group), `ANTHROPIC_MODEL` and
`--model` (`--model`, else the first chat model; also the Opus, Sonnet and
sub-agent models), `ANTHROPIC_DEFAULT_HAIKU_MODEL` and
`ANTHROPIC_SMALL_FAST_MODEL` (`--small-model`, else the same),
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_AUTOUPDATER` and
`DISABLE_TELEMETRY`. The same values go in a temporary file passed as
`--settings`, so they outrank an `env` block in your own settings; that file
also switches off the Bedrock, Vertex and Foundry routes, an API key, extra
request headers and an `apiKeyHelper` that your own settings might set.
`ANTHROPIC_API_KEY`, other `ANTHROPIC_*` variables, Bedrock/Vertex/Foundry
switches and other providers' keys are removed from its environment.
**Untouched:** `~/.claude/settings.json` and `~/.claude.json` (never modified);
the rest of your Claude Code configuration (permissions, hooks, MCP servers,
memory) applies as usual, so Claude Code asks according to your own permission
settings. No Claude Code version is pinned: galopin prints the version it found
and checks nothing. The variable names are Claude Code's documented ones,
checked against 2.1.317 for the endpoint, the bearer token and the model name.
Anthropic-hosted server tools (such as web search) may not work through the gateway.
**Does not apply:** protected paths, Plan/Ask/Auto, the review log.

#### Connectors in a launched tool

Every `galopin launch` tool (opencode, goose, vibe, claude) also gets the **Cerea
connectors**, with no flag: one extra MCP server, `cerea-connectors`, in the tool's
**temporary** config (nothing of yours is edited). galopin serves it on a loopback
port for as long as the tool runs, behind a random per-launch secret (never the
machine's long-lived one), and stops it when the tool exits. Where it goes:

- **claude**: a temporary `--mcp-config` file, **merged** with your own MCP servers
  (galopin never passes `--strict-mcp-config`);
- **opencode**: the `mcp` key of the `OPENCODE_CONFIG_CONTENT` layer launch already
  uses;
- **goose**: an extension in the temporary `config.yaml`;
- **vibe**: an `[[mcp_servers]]` table (transport `streamable-http`, headers in its `auth` block) in the temporary `config.toml`.

It offers this computer's own connectors (its `mcp.json`, unless `galopin goose setup
--no-connectors` withdrew them) and your Cerea connectors,
the same list as `galopin goose setup`: your one list in **Resources → Agents →
Connectors your agents may use**, while the switch **Apps on my computers may use
these connectors too** is on. That switch is the consent. Cerea's connectors travel
over the computer's link to Cerea, which only a running `galopin run` (or the
service) holds, and `launch` never dials Cerea itself; so the launch forwards to
that running galopin's local-agents endpoint (`run` creates its file,
`local-agents.json`, itself, so every `galopin run` and `serve` now opens that loopback port, 41970 by default, behind a secret and serving only the Cerea connectors, gated by the Resources switch; before, only goose setup did). Before it sends that endpoint's
long-lived secret anywhere, the launch asks a secret-free challenge (a nonce, answered
with an HMAC only the real galopin can compute); a process that merely listens on the
port never sees the secret. Without a running galopin, only this computer's own
connectors are offered (unless `galopin goose setup --no-connectors` withdrew them).
The Cerea tool list is cached for a few seconds, and the launch lists connectors in
the background, so the tool never waits for it. When the switch is off, or nothing is chosen, Cerea offers none. galopin
prints one line on stderr saying which case you are in, for example
`galopin: connectors: 3 from Cerea, 1 from this computer` or
`galopin: connectors: 0 from this computer; none from Cerea (the switch ... is off,
...)`. A call is governed by the **tool's own approval rules**: this is convenience,
not enforcement, and galopin's Plan/Ask/Allow and review log do not apply.

### Making `launch` your default: `galopin setup TOOL`

```sh
galopin setup claude              # installs a claude-galopin command
galopin setup claude --default    # also a shim named claude, on a PATH you opt into
galopin setup claude --remove     # deletes what setup created
```

`setup TOOL` (opencode, goose, vibe or claude) installs a small command,
`TOOL-galopin`, beside the galopin binary (`~/.local/bin`, or `GALOPIN_INSTALL_DIR`)
that runs `galopin launch TOOL "$@"`: type `claude-galopin` instead of `claude` and
the tool goes through the gateway. With `--default` it also writes a shim named
`TOOL` into a directory galopin owns, `<install dir>/galopin-shims`, and prints the
exact line to put that directory first on your `PATH`
(`export PATH="…/galopin-shims:$PATH"`); galopin does not edit your shell files, so
the line is yours to add (and to remove). The shim finds the real tool by leaving its
own directory out of `PATH` (every galopin command does, `run` included, so the
supervised engine never resolves a shim either; `launch` also refuses a tool binary
that is one of setup's shims, and a launch started inside a launch). Nothing in the tool's own configuration is touched and
no service is installed. Running it again is safe; a file of the same name that setup
did not write is never overwritten, and `--remove` deletes only files setup wrote
(each starts with a `# galopin-setup:` marker line).

`--default` means two things by mode: plain `setup TOOL --default` is the PATH shim;
`setup goose --desktop --default` makes `galopin` goose's default provider. The tool's
own flags pass through the command untouched (`claude-galopin -p "hi" --model X`).

`setup TOOL --desktop` is for desktop apps and editor plug-ins that need an HTTP
provider; see [Your own goose, through galopin](#your-own-goose-through-galopin).
goose is the one wired today. `setup claude --desktop` is refused: Claude Code has no
desktop provider to write.

### Keeping it running

`galopin run` stops when its terminal closes. The service is **optional**: it keeps
it going, start at login, restart if it stops, and you can remove it again at any
time (`galopin service uninstall`). Without it, `galopin run` in a terminal works the
same while that terminal is open, and `galopin launch` needs neither. It is the last
step of the **Pair a computer** dialog, and you can run it any time after pairing:

```sh
galopin service install      # write the service, enable it, start it now
galopin service status       # installed? running? starts at login? where is the log?
galopin service uninstall    # stop it and remove the service
galopin status               # how galopin is kept running here, and how to stop it
```

`galopin status` says whether galopin runs as the service, in a terminal
(`galopin run` left open), as a LaunchAgent on a Mac, or in a container, with how to stop or
remove it. galopin reports the same word to Cerea (`hello.agent.runMode`) and the
Agents panel shows it as a short label next to the computer's name ("service",
"terminal", …; its tooltip says "Runs as a service", "Runs in a terminal", …); the
computer's **···** menu, **How it runs…**, shows what that means and how to stop or
remove it. A computer whose galopin is run by the Cerea desktop app is labelled
"Desktop app" instead of "terminal".
`status` tells a `galopin run` apart from a launch's proxy by the pairing lock only
`run` and `serve` take.

It runs **this** galopin binary as `galopin run`. To run with other options (an
ACP engine, a machine name), pass them after `--`:
`galopin service install -- --backend acp --acp-command "my-agent acp" --machine-name build-box`.
Running `install` again updates the service and restarts it.

- **Linux**: a systemd user unit, `~/.config/systemd/user/galopin.service`, enabled
  and started with `systemctl --user`. It does not run while nobody is logged in
  unless lingering is on; `install` checks and, if it is off, prints the one
  command to run (`loginctl enable-linger "$USER"`, which may need sudo; galopin
  never runs sudo). Log: `journalctl --user -u galopin -f`.
- **macOS**: a LaunchAgent, `~/Library/LaunchAgents/org.cerea.galopin.plist`, loaded
  with `launchctl`. Log: `~/Library/Logs/galopin.log`. On a Mac that runs the Cerea
  desktop app, the app keeps galopin running; do not install the LaunchAgent too.
- **Windows**: there is no Windows build of galopin; use WSL and run this there.
- **Containers**: no service. Run the container detached,
  `docker run -d --restart unless-stopped …` (the dialog prints it).
- **Updating**: `galopin upgrade` and `install.sh --upgrade` stop the systemd
  service and start it again on Linux. On macOS, run `galopin service uninstall`,
  upgrade, then `galopin service install`.

The commands need a galopin from the Cerea that added them: update galopin first on
an older computer. To set it up by hand, or where `galopin service` does not fit,
the manual way follows.

**By hand, Linux**, as a systemd user service, so galopin starts at boot, restarts if it
crashes, and keeps running after you log out. Run these as the user that
enrolled the computer (not root), once `galopin run` works in a terminal:

1. Stop the `galopin run` you started by hand (Ctrl-C in its terminal), so two
   copies don't fight over the computer's link.
2. Write the unit. It's the same file as `agent/packaging/galopin.service` in
   the Cerea repository:

   ```sh
   mkdir -p ~/.config/systemd/user
   cat > ~/.config/systemd/user/galopin.service <<'UNIT'
   [Unit]
   Description=galopin: this machine's link to the chat's /code panel
   After=network-online.target
   Wants=network-online.target

   [Service]
   ExecStart=%h/.local/bin/galopin run
   Restart=on-failure
   RestartSec=10
   # 78 = this machine was revoked in the /code panel: restarting cannot fix it.
   RestartPreventExitStatus=78
   # opencode must be on this PATH; add its directory if it lives elsewhere
   # (`command -v opencode` tells you where).
   Environment=PATH=%h/.local/bin:%h/.opencode/bin:%h/.npm-global/bin:/usr/local/bin:/usr/bin:/bin

   [Install]
   WantedBy=default.target
   UNIT
   ```

3. Start it now and at every boot, and keep it running while you're logged out:

   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now galopin
   loginctl enable-linger "$USER"
   ```

   `enable-linger` is what lets a user service run with nobody logged in. Some
   distributions ask for `sudo loginctl enable-linger <user>`.

4. Check it:

   ```sh
   systemctl --user status galopin       # "active (running)"
   journalctl --user -u galopin -f       # its log; Ctrl-C to stop following
   ```

   The computer shows as online in the /code panel within a few seconds.

**After updating galopin** (re-running the install line from the pairing
dialog), restart the service so it runs the new binary:
`systemctl --user restart galopin`.

**Over SSH,** if `systemctl --user` answers "Failed to connect to bus", your
session has no user bus. Log in again, or run
`export XDG_RUNTIME_DIR=/run/user/$(id -u)` first.

**By hand, macOS**, as a LaunchAgent:

```sh
sed "s/USER/$USER/g" org.cerea.galopin.plist > ~/Library/LaunchAgents/org.cerea.galopin.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/org.cerea.galopin.plist
tail -f ~/Library/Logs/galopin.log
```

Both run `~/.local/bin/galopin run` with a PATH that includes the usual
places opencode installs to. Edit that PATH if yours is elsewhere.

To keep it back up after a revoke, re-enroll (or delete `machine-id`) and
start `run` again. The systemd unit does not restart it after that exit
(`RestartPreventExitStatus=78`, kept from the pre-rename unit); launchd
cannot filter on exit code, so it restarts once, finds the computer id marked
revoked, and exits 0 to end the loop — `launchctl kickstart` the job after
re-enrolling.

**If the agent says your enrollment expired** (after a redeploy, for instance),
sign in again with `galopin auth login` on that computer — no re-enroll, no new
computer id, and a running agent picks the new credential up without a restart.
Only a computer **revoked** in the `/code` panel needs the pairing command
again. The agent reports this at once instead of hanging; the
[details](#when-the-refresh-token-dies) are under "How it works".

### Removing a computer

1. Revoke it in the `/code` panel. The chat tombstones the pairing and
   closes the link, the agent logs `machine revoked, not reconnecting`, and
   a later connection under the same computer id is refused. The agent then
   revokes its own refresh token at the IdP (RFC 7009, the discovery
   document's `revocation_endpoint`) and clears the tokens from its
   credential file, so the revoked computer can no longer reach the gateway
   either. If the IdP can't be reached, it says so in the log; the tokens are
   cleared anyway, and the refresh token lapses at its own expiry.
2. Stop the service: `systemctl --user disable --now galopin`, or
   `launchctl bootout gui/$(id -u)/org.cerea.galopin`.
3. Delete `<config-dir>/galopin/`. Re-enrolling later mints a new computer
   id, which is paired afresh.

### How the desktop app's This computer tab decides what it shows

The tab reads files and asks the server; it runs no galopin command to find out.

- **Connectors-only or coding agents.** From the pairing's `credentials.json`: `"mode": "connectors"` is connectors-only; no mode (an older file) or any other value is a coding-agent computer, and `"engine"` names its engine (opencode when absent).
- **May this account use coding agents?** From the server's per-user `codeAgentsEnabled` (the gateway's `code_agents` capability), read with the profile's own web session. Signed out, offline or an older server: unknown, and the **Add coding agents** button is shown.
- **Waiting for confirmation.** For a coding-agent computer the tab reads the account's computers from the server and looks for one with this computer's host name that is still pending. The list does not carry galopin's machine id, so the match is by name; with no match the row shows no confirmation line.
- **Add coding agents** stops galopin, runs `galopin enroll --yes` for the same profile with agents on (a new computer id, so a new pending computer in Agents; `mcp.json` and the shared folders are kept), and starts it again. The old connectors-only row stays in Local connectors, offline, until you remove it.
- **The browser** is the app's when `mcp.json`'s `cerea-playwright` entry runs `browser mcp-launch --connect-file FILE` for this profile's own endpoint file. Any other `cerea-playwright` entry is a standalone browser and is never replaced without a yes in a dialog that names it; the retired `cerea-browser` entry (ADR 0144) is replaced with no question. The setup is `galopin browser setup --connect-file FILE` then `galopin browser enable --connect-file FILE` (setup also moves a computer off the retired entry), run after pairing and at every start that finds the browser missing or retired.
- **Folders** come from `galopin files list --json` and change with `files add`, `files remove` and `files set`, each given the profile's `--creds`. A galopin without them (it predates the files connector) makes the section read that it needs a newer version of the app.

### Removing the retired macOS app

The menu-bar app **Cerea connector** is retired: releases no longer carry it. A Mac that still has it removes it with its own files:

1. Revoke the Mac in the `/code` panel, as above.
2. Quit **Cerea connector** from the menu bar, then delete `Cerea connector.app` from Applications (or `~/Applications`) and `~/Library/LaunchAgents/org.cerea.connector.plist` (its login item).
3. If `~/Library/LaunchAgents/org.cerea.galopin.plist` or `~/Library/Application Support/galopin/org.cerea.galopin.plist` exists, stop and delete it (`launchctl bootout gui/$(id -u)/org.cerea.galopin`, then delete the files).
4. The pairing stays in `~/Library/Application Support/galopin/`. Delete that folder and `~/Library/Logs/galopin.log` to remove it too. Re-enrolling later mints a new computer id.

To use the Mac with Cerea now, install the [Cerea desktop app](agent-machines.md#on-a-mac).

### Removing galopin from a computer

A checklist for taking galopin off a computer completely, in this order. Every
path below is the one galopin itself uses. `<config-dir>` is the user's
configuration directory as Go reports it (`os.UserConfigDir`): `~/.config` on
Linux (or `$XDG_CONFIG_HOME`), `~/Library/Application Support` on macOS.

!!! note "Windows"

    galopin is built for Linux and macOS only (`agent/packaging/build-dist.sh`),
    and ships no Windows service file. On Windows, use it inside WSL and follow
    the Linux steps there, or run the [container](#running-galopin-in-a-container),
    where removing the container (and its named volume, if you kept one) is the
    whole clean-up. The only Windows rule galopin has is that its directory would
    be `%AppData%\galopin` (what `os.UserConfigDir` returns there).

1. **In Cerea, remove the computer first.** An agent computer: Agents panel, the
   computer's menu, **Revoke**. A connectors computer: Resources, Connectors,
   **On your computers**, **Revoke** on the computer. This invalidates the
   pairing and the computer's own browser key at once (a later connection under
   the same computer id is refused), and a running galopin revokes its refresh
   token at the identity provider and clears it (see
   [Removing a computer](#removing-a-computer)). Do this while the computer is
   still on, so it can clean up its own credential.
2. **Stop and remove the service.** `galopin service uninstall` does it on Linux and macOS; by hand:
   - Linux: `systemctl --user disable --now galopin`, then
     `rm ~/.config/systemd/user/galopin.service` and
     `systemctl --user daemon-reload`. (If you ran `loginctl enable-linger "$USER"`
     only for galopin, `loginctl disable-linger "$USER"` undoes it.)
   - macOS: `launchctl bootout gui/$(id -u)/org.cerea.galopin`, then
     `rm ~/Library/LaunchAgents/org.cerea.galopin.plist`.
   - If you ran `galopin run` by hand, stop it with Ctrl-C.
3. **Undo what galopin added to other tools, before deleting anything.**
   - Browser: `galopin browser disable --remove-profile`. It removes the
     `cerea-playwright` entry (and a retired `cerea-browser` one) from `mcp.json`, and
     deletes the browser profile (its saved logins). Without
     `--remove-profile` the profile is kept.
   - goose, if you ran `galopin goose setup`: `galopin goose setup --remove`.
     It deletes the `galopin` provider file in your goose config directory and
     the "Cerea connectors" extension entry, and restores your default provider
     if `--default` had changed it.
4. **Delete the binaries.** `${GALOPIN_INSTALL_DIR:-~/.local/bin}/galopin` and
   the directory `${GALOPIN_INSTALL_DIR:-~/.local/bin}/galopin-goose/` (the
   pinned goose the installer put there) and, for the Mistral Vibe engine,
   `${GALOPIN_INSTALL_DIR:-~/.local/bin}/galopin-vibe/` (its Python environment). If you installed opencode with the
   installer's `--with-opencode`, `~/.opencode/bin/opencode` is also from the
   installer; remove it if nothing else of yours uses it.
5. **Delete galopin's own directory, `<config-dir>/galopin/`.** It holds only
   galopin's files: `credentials.json`, `opencode.json`, `policy.json`,
   `mcp.json`, `machine-id`, `status.json`, `workspaces.json`, `audit.log`,
   `opencode-overlay.json`, `opencode-tools/`, `local-agents.json`,
   `profiles.json`, `delegate-reports.json`, `goose-setup.json`, `goose/`,
   `connectors/` (sign-in tokens of your local servers) and `browser/`
   (`runtime/`, `profile/`, `ms-playwright/`, `key`, `browser.json`). Take a
   copy of `mcp.json` first if you want to keep your connector list. The
   directory `goose/data/sessions` inside it is a link to your own goose
   session store: delete the directory with `rm -r` (which removes the link, not
   what it points at), never with a command that follows links. Also remove
   opencode's scratch files if present: `$XDG_RUNTIME_DIR/galopin/` (cleared at
   logout anyway) or `<cache-dir>/galopin/` (`~/.cache` on Linux,
   `~/Library/Caches` on macOS). galopin writes no other place: attachments are
   kept by Cerea, not on the computer.
6. **What stays yours.** Your own `~/.config/opencode` and `~/.config/goose`
   (apart from what step 3 removed), your goose sessions, your projects and
   their files, and your own opencode or goose installs. galopin never wrote in
   them, with the two exceptions listed in step 3.

### What is kept where

|                                                             | Where it lives                                                   |
| ----------------------------------------------------------- | ---------------------------------------------------------------- |
| your code, your working tree, the session's live transcript | your computer                                                    |
| the pairing record — name, computer id, policy, owner       | the chat's database                                              |
| prompts, replies, file contents                             | in flight only, over your computer's own outbound TLS connection |
| your LLM spend                                              | the gateway's ledger, against your account and billing group     |

Pairing records are scoped to you: nobody else's panel can see or revoke your
computers.

## How it works

!!! info "Background"

    You do not need any of this to pair a computer or use the panel. It is here
    for anyone who wants to know what runs where.

### The shape of it

```
your laptop                          the deployment
┌───────────────────────┐            ┌───────────────────────────┐
│ opencode               │──── /v1 ─▶│ the gateway (bills you)    │
│   ▲                    │           │                            │
│   │ shim               │           │ Cerea (the machine link)   │
│ galopin ───────────────┼─ outbound ┼──── WSS ───────────────────▶
└───────────────────────┘            └───────────────────────────┘
```

One binary, one credential. `galopin` supervises `opencode serve`, dials
**out** to this deployment over WSS and authenticates with the same OIDC
access token its enrollment minted — the identical credential that
authenticates its `/v1` calls to the gateway. There is no relay and no second
process to run: revoking your account at the identity provider
kills both the control link and the LLM link within one access-token
lifetime. The wire protocol both ends speak is `agent/PROTOCOL.md`; the
gateway facts galopin's enrollment relies on (the IdP client
`opencode-enrollment`, its refresh-token lifetimes, `x-bill-to`) belong to
the Pystino gateway and are documented there.

### One binary, two jobs

| Job         | What it carries                                                                                                  | Command                                                                   |
| ----------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **LLM**     | opencode → the local refreshing shim → gateway `/v1`, billed to the signed-in user                               | `galopin enroll`, then the shim starts with `run` (or alone with `serve`) |
| **control** | the computer dials _out_ to the chat over WSS (`/api/v2/code/machine`), so the chat's `/code` panel can drive it | `galopin run`                                                             |

Nothing else needs pairing: the computer connects outbound with
its own enrollment token, and you confirm it in the `/code` panel
(`agent/PROTOCOL.md` §4).

### Why a shim at all

An OIDC access token expires in minutes; opencode holds a **static**
`apiKey` in its config and has no notion of renewal. So the token never
reaches opencode. `enroll` stores the _refresh_ credential, `serve` (which
`run` also starts) holds it, and the written `opencode.json` points its
`baseURL` at `http://127.0.0.1:<port>/v1` — the shim. Every request gets a
fresh bearer and the recorded `x-bill-to` injected on the way past.

The default shim port is **41871**, bumped upward while occupied and then
recorded in the config, so `enroll`'s own loopback callback listener and the
shim never collide.

### Which scopes `enroll` asks for

`enroll` asks for `openid profile email groups offline_access`, narrowed to
what the issuer's discovery lists in `scopes_supported` (`openid` always stays;
without a list, all five are asked for). Some providers, Infomaniak among them,
answer `invalid_scope` to a scope they do not list, and publish `groups` as a
claim only. `enroll` prints a note when it leaves something out.

`offline_access` is how most IdPs are told to issue a refresh token. One that
does not list it but lists the `refresh_token` grant is asked without it, and
`enroll` checks the token response: **no refresh token means no enrollment**.
It stops with "the IdP issued no refresh token … so this computer could not
stay signed in" rather than write a computer that would lose its sign-in
within the hour. Enable refresh tokens for the `opencode-enrollment` client at
the IdP, then enroll again. Without a `groups` scope, billing by group needs
the IdP to put a groups claim in its tokens anyway (the gateway's
`--oidc-groups-claim`).

### When the refresh token dies

A gateway or IdP redeploy can revoke the refresh token the shim holds. That
is expected and recoverable — sign in again with `galopin auth login` (only a
computer revoked in the `/code` panel needs a re-enroll) — but the failure has
to be fast and legible, not a 502 that opencode's client quietly retries into
a long hang:

- **A 401, not a 502, once the refusal is permanent.** The token endpoint's
  `invalid_grant` (RFC 6749 §5.2) answers `401` with an OpenAI-shaped body
  (`{"error":{"message","type","code":"enrollment_expired"}}`), which
  opencode's client never retries — a 401 stops it cold and surfaces the
  message verbatim. A transient refusal still answers the old `502`, which
  opencode does retry.
- **Refreshed proactively, not just on request.** The shim refreshes once at
  startup and then every 15 minutes, well inside the access-token lifespan,
  so its state is already known before opencode ever sends a request.
- **A status file and a health endpoint, kept in sync.** Every state change
  (`ok` / `expired` / `unreachable`) is written atomically to
  `<state-dir>/status.json` as `{"state","checkedAt","message"}`, and the
  same JSON is served at `GET http://127.0.0.1:<port>/galopin/health`.
- **The dead state is not for ever.** Once the shim has latched `expired` it
  answers from that verdict instead of hitting the IdP again — but
  `galopin auth login` rewrites the credential file's token fields under the
  same lock the shim refreshes under, and the shim notices the newer file on
  its next request or 15-minute tick: it adopts the new tokens, clears the
  verdict and serves again, with no restart.

### "Too many requests" from the sign-in server

**What you see.** `galopin: link: disconnected (getting access token: refresh
rejected (temporarily_unavailable): Too many requests. The endpoint is
temporarily unavailable. Try again later.)`, or a device-code sign-in that ends
with `token endpoint refused: temporarily_unavailable`. The agent is not
revoked and the credential is not dead: the sign-in server (the bundled
Authelia) is rate-limiting its token endpoint, and it answers every client
until the limit's window passes.

**Why.** Authelia limits each server endpoint (its
[server endpoint rate limits](https://www.authelia.com/configuration/miscellaneous/server-endpoint-rate-limits/)),
and the token endpoint's defaults are low: 30 requests a minute, 50 in 10
minutes, 100 an hour, counted for all clients together. A device-code sign-in
polls every 5 seconds, so one that takes a few minutes uses up the 10-minute
allowance; several computers behind one address refreshing together do the
same. Two galopin processes sharing one pairing make it worse, because they
rotate the refresh token against each other.

**What galopin does.** It waits instead of retrying every 30 seconds: the
server's `Retry-After` when it sends one, else 30 seconds growing to 10 minutes
with some jitter, and it says so in its log ("the sign-in server is
rate-limiting; retrying in 4m"). The device-code sign-in slows its polling the
same way (up to a minute between polls) and keeps the code alive. Only one
galopin can run per pairing: a second one stops with "another galopin is
already running with this pairing (PID n)". See what runs
it with `galopin service status` (or `galopin status`); stop it with Ctrl-C (a terminal),
`galopin service uninstall` (a service) or by quitting the desktop app, before
running another or before `galopin enroll`. A service restart (`galopin
service install` again, `systemctl --user restart galopin`) is fine: the new
process waits a few seconds for the old one to exit.

**Wait or raise the limit.** Waiting works: the limit clears within the hour,
and a running agent reconnects by itself. To stop it happening, raise the
limit. The kit's `authelia/configuration.yml` does this from the next kit release on:

```yaml
server:
  endpoints:
    rate_limits:
      openid_connect_token:
        enable: true
        buckets:
          - period: "1 minute"
            requests: 120
          - period: "10 minutes"
            requests: 600
          - period: "1 hour"
            requests: 2000
```

A deployment that edited that file keeps its own copy through a kit update: add
the block above by hand, then `docker compose up -d --force-recreate
authelia`. Authelia has no limit key for the device-authorization endpoint
(4.39), so only the token endpoint needs it. With an external IdP, look for
that IdP's own rate limit.

### The device flow prints the code-bearing URL

Both bundled IdPs issue `verification_uri_complete`, which carries the user
code as a query parameter — what `enroll` prints as `open:`, so one paste
does what open-plus-type would; the bare code is still printed on its own
line, because a wrapped URL pastes broken and a typed code does not. An IdP
that omits the complete URI falls back to `verification_uri`.

### What `enroll` writes into `opencode.json`

```json
{
	"$schema": "https://opencode.ai/config.json",
	"enabled_providers": ["pystino"],
	"provider": {
		"pystino": {
			"npm": "@ai-sdk/openai-compatible",
			"name": "Pystino",
			"options": { "baseURL": "http://127.0.0.1:41871/v1" },
			"models": {
				"my-model": {
					"name": "My Model",
					"limit": { "context": 131072, "output": 16384 }
				}
			}
		}
	}
}
```

Three things in there are load-bearing:

- **No `apiKey`.** opencode would send it verbatim and it would expire. The
  shim owns the credential instead (its own per-install secret goes in
  `apiKey`, never the gateway bearer).
- **`enabled_providers: ["pystino"]`.** opencode's own allowlist — without it
  a built-in provider with ambient credentials (an `ANTHROPIC_API_KEY` in the
  environment, a logged-in Copilot) offers models that bypass the gateway
  entirely, and that spend never lands in the account the enrollment exists
  to bill. `--allow-opencode-provider` omits the key for operators who want
  both.
- **`limit.context` and `limit.output` on every model.** Both keys are
  _required_ by opencode's schema for custom-provider models: omit either
  and opencode refuses the whole file. Where the gateway publishes no hint
  the CLI writes defaults (131072 context, 16384 output) rather than
  omitting the key.

Only chat-kind models make the list. An embedding tier in a coding agent's
model picker is one accidental keypress from a 400.

### The state directory

Credentials and everything else galopin writes on its own behalf —
`credentials.json` (carries the shim secret), `machine-id`, `policy.json`,
`revoked`, `opencode-overlay.json`, `workspaces.json`, `status.json` and
`audit.log` — live in `<config-dir>/galopin/`, and so does the `opencode.json`
`enroll` writes by default (its path is recorded in `credentials.json` as
`opencode_config`, which is how `run` finds it). opencode's own config,
`~/.config/opencode/opencode.json`, is left alone.

`audit.log` is the local record of terminal opens/closes and policy
refusals — rotated JSON lines, never a byte of keystrokes, output, or file
content. It is the one record of a computer's `/code` activity that Cerea
itself cannot rewrite.

`opencode-tmp/` there is opencode's TMPDIR while galopin supervises it,
emptied on every (re)start: opencode is a Bun binary that extracts its
native libraries (~5 MB) into TMPDIR on each start and never removes them,
which on a computer whose `/tmp` is tmpfs slowly fills RAM.
