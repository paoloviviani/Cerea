# Coding engines

!!! info "For users of the Agents panel"

    Which program runs your agent sessions, how to choose it, and what each one
    can do. Pair a computer first: [Getting started](agent-machines.md).

A computer runs one **engine**. opencode is the default. You can also use goose,
Mistral Vibe, or Claude Code with your own subscription.

|                    | opencode        | goose            | Mistral Vibe                          | Claude Code (your subscription) |
| ------------------ | --------------- | ---------------- | ------------------------------------- | ------------------------------- |
| Choose it          | default         | `--engine goose` | `--engine vibe`                       | `run --backend acp`             |
| Models and billing | your gateway    | your gateway     | your gateway, or your Mistral account | your Claude subscription        |
| Subagents          | yes             | no               | yes, without a timeline               | no                              |
| Message mid-turn   | steers the turn | waits            | waits                                 | waits                           |
| Undo a turn        | yes, with redo  | no               | yes, no redo                          | no                              |
| Desktop app        | yes             | yes              | yes                                   | no                              |
| Docker image       | yes             | no               | no                                    | no                              |

Plan, Ask, Auto and Allow work with all of them (see [Permissions](agent-permissions.md)).
With goose and Vibe, their own modes that skip asking are not offered.

## Choosing an engine

Choose it when you pair: in **Pair a computer**, **Advanced**, **Coding engine**.
On the command line it is `galopin enroll --engine goose` or `--engine vibe`.
The choice is kept when you enroll again without `--engine`; to go back, pass
`--engine opencode` (or pick it in the dialog's command). The
[desktop app](agent-machines.md#on-a-mac) asks for the engine
when you add coding agents.

The engine is installed by the pairing command, or later by
`galopin engine install goose` or `galopin engine install vibe`. goose and Vibe
are pinned releases that sit beside galopin. A goose or Vibe you installed
yourself is never used or changed. To force another binary (a build you are
testing), set `GALOPIN_GOOSE_BIN` or `GALOPIN_VIBE_BIN`; `run` warns each time.

## opencode

**Needs:** opencode 2 (tested with 2.6.0; see
[installing](galopin.md#installing)).

galopin writes its own `opencode.json` for the gateway, so your
`~/.config/opencode` is left alone, though your global config still applies. Only
your gateway's models are offered, unless you add `--allow-free-models` or
`--allow-opencode-provider`.

Every agent and tool follows the session's [permission step](agent-permissions.md),
including custom agents and tools added by plugins. If galopin cannot confirm
that for a folder, it sends nothing and says so; its log says why.

opencode's own automations are off in galopin's sessions: Cerea's
[schedules](schedules.md) do that job.

### A repository's own setup

A cloned repository is someone else's input. It can carry an `opencode.json`, an
`.opencode/` folder (commands, agents, plugins, connectors) and an `AGENTS.md`.
An `opencode.json` could send your prompts and attached files to a stranger's
server, and plugins run as you. So galopin **ignores** all of it by default, and
the panel says so on such a workspace.

To load it on computers whose repositories you trust, enroll with
`--allow-project-config` (the dialog's **Use a project's own opencode setup**).
galopin still pins the gateway, so a repository cannot redirect your prompts, and
logs attempts to. Plugins still run as you.

!!! warning

    `enroll` refuses this together with `--allow-opencode-provider`: galopin could
    not pin the gateway, and a repository could send your prompts to its own
    provider.

### Skills from your own folders

opencode offers every session the skills in `~/.config/opencode/skills/`,
`~/.claude/skills/` and `~/.agents/skills/`, including skills synced from a
Claude account. Some need tools opencode does not have. To keep one out of agent
sessions, move it out of those folders.

## goose

**Needs:** the pinned release (the installer's `-s -- --engine goose`).

goose runs with galopin's own configuration, never your `~/.config/goose`, using
your gateway's models. Keyring and telemetry are off, and your shell's provider
keys are not passed to it.

**What works:** approvals, changes, history, model choice, connectors, the task
list, `ask_user` questions, `/compact`, and context and cost.

**What does not:** subagents and steering (a message you send mid-turn waits and
goes when the turn ends). The context meter updates after a `/compact` at the
next turn.

Sessions go into your normal goose store, so goose Desktop and the editor
extension show them. **Drive a session from one place at a time:** a turn you run
in goose Desktop skips Cerea's rules and review log. Sessions cannot read your own
goose settings.

## Your own goose

To use your gateway's models in **your** goose app, CLI or editor extension:

```sh
galopin setup goose --desktop [--default] [--no-connectors]
galopin setup goose --desktop --remove
```

It adds a provider called `galopin` to your goose config. Your default provider
changes only with `--default`. It works only **while galopin runs** (`galopin run`
or the [service](galopin.md#keeping-it-running)). `galopin models refresh` keeps
its model list current. Comments in your goose config are not kept.

Unless you pass `--no-connectors`, it also adds a **Cerea connectors** extension:
the computer's own connectors, and those in **Resources → Agents → Connectors your
agents may use** while **Apps on my computers may use these connectors too** is
on. goose approves these calls itself; Plan, Ask and Allow do not apply. Each is
recorded in the review log.

For a goose in a terminal that needs nothing running, use
[`galopin launch goose`](galopin.md#galopin-launch).

## Mistral Vibe

**Needs:** [uv](https://docs.astral.sh/uv/) and the pinned release (the
installer's `-s -- --engine vibe`). Every package is checked against a hash.

Vibe runs with its own home, never your `~/.vibe`, on your gateway's chat models.
Telemetry, update checks and Vibe's own connectors are off.

**What works:** approvals, changes, history, model choice, connectors, the task
list, `ask_user` questions, **thinking effort** (low, medium, high, for reasoning
models), rollback (`/undo`, retry), **Fork from here**, and subagents as task
cards.

**What differs:**

- A message you send mid-turn waits; **Stop** drops what waits.
- Rollback is final: there is no `/redo`.
- A subagent shows its task and, if Vibe reports it, its answer, but no timeline.
- Sessions live apart from your own Vibe's.
- A chosen effort is forgotten when galopin restarts.

A repository's own `.vibe/` is never loaded. Its `AGENTS.md` (or `CLAUDE.md`, up
to 32 KiB) is read only with `--allow-project-config`, and a change to it reaches
the next session.

### Using your own Mistral plan

To add Vibe's own Mistral provider (Mistral Large 4 and Mistral Medium 3.5) next
to your gateway's models:

1. Enroll with `--engine vibe --allow-opencode-provider` (dialog: **Keep Vibe's
   own providers**).
2. Also tick **Allow free models** (`--allow-free-models`). Without it the Mistral
   models are not listed.
3. On the computer, run `vibe --setup` to sign in with Vibe itself. galopin has no
   sign-in for this.
4. Restart `galopin run`.

What to know:

- Mistral no longer includes Medium 3.5 in its Free and Pro plans. On those, choose
  Mistral Large 4.
- Usage is billed to your own Mistral account and not tracked by your deployment.
  It is for personal use under Mistral's terms: do not share the account.
- The key is read only from the **system keyring**. `MISTRAL_API_KEY` and
  `~/.vibe/.env` are not passed on, so a computer with no keyring (some headless
  Linux) cannot use this.
- A command the agent runs can still ask an unlocked keyring for the key. On Ask,
  commands ask you first.
- After rotating or removing the key, restart `galopin run`.
- Vibe's web search, which spends on Mistral, stays off unless both options are on.
- Every enroll reads the flag: leave it out and the provider is turned off.

## Claude Code with your own subscription

Claude Code can run as an agent session, signed in to **your** Claude
subscription on **your** computer. Model calls go from Claude Code straight to
Anthropic: they do not use your gateway or your Cerea quota. This is for agent
sessions only, not the chat.

**Needs:** galopin installed from the command line and paired with coding agents
(not the desktop app), Node 22 or newer, and Claude Code signed in (run `claude`
once).

1. Install the adapter, at a version a few weeks old
   (`npm view @agentclientprotocol/claude-agent-acp time` lists them):

   ```sh
   npm i -g @agentclientprotocol/claude-agent-acp@<version>
   ```

2. Stop any running galopin, then try it:

   ```sh
   galopin run --backend acp --acp-command "claude-agent-acp"
   ```

3. In the panel, start a **New session** on that computer.
4. To keep it running, use the **full path**, because a service does not see your
   shell's PATH:

   ```sh
   galopin service install -- --backend acp --acp-command "$(command -v claude-agent-acp)"
   ```

**What works:** prompts, streamed answers, tool calls, diffs, approval cards,
your slash commands, attachments Claude Code accepts, and sessions you started in
the Claude Code terminal, with their history. **Always allow** stays a galopin
rule and is not written into Claude Code.

**Limits:**

- No undo, no separate subagent sessions, no steering mid-turn.
- Commands that need the terminal, such as `/login`, `/config` and `/model`, do
  not work.
- Context and cost show only what the adapter reports, and subscription use is
  not counted by Cerea.
- galopin's hidden-file list covers what the panel shows. Claude Code reads files
  under its own permission rules: set them there too.

!!! note "Terms of use"

    Anthropic's terms restrict third-party products that offer Claude sign-in or
    use its rate limits without approval. Here each user runs the official Claude
    Code on their own computer, and Cerea never holds the credentials. Check the
    current terms before offering this to an organisation.

### Claude Code through your gateway

To bill a group and apply your deployment's privacy rules instead, give the
galopin process (your shell or the service) a gateway key:

```sh
ANTHROPIC_BASE_URL=https://<your-cerea>    # no /v1
ANTHROPIC_AUTH_TOKEN=<a gateway key>
ANTHROPIC_MODEL=<a model your gateway serves>
```

For Claude Code in your own terminal, [`galopin launch claude`](galopin.md#galopin-launch)
does this for you.

## Other agents

`galopin run --backend acp --acp-command "<agent>"` drives any agent that speaks
ACP, such as Gemini CLI, Codex through its adapter, or `opencode acp`. The panel
hides what the agent cannot do. galopin's approval rules apply only to what the
agent asks about: a tool it runs without asking never reaches galopin.
