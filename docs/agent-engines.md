# Coding engines

!!! info "For users of the Agents panel"

    Which program runs your agent sessions, how to choose it, and what each one
    can do. Pair a computer first: [Getting started](agent-machines.md).

A computer can run several agents. galopin finds opencode, Mistral Vibe and goose,
starts each one it finds, and offers them all: you pick one when you start a
session. One of them is the **default**. They use your gateway and follow the
same permission rules, unless an agent is on [your own settings](#cereas-settings-or-your-own). You can also use Claude Code with your own
subscription.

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
With goose and Vibe, their own modes that skip asking are not offered. Neither has a plan
agent: on them **Plan** is the permission step alone, and galopin refuses every change.

## Choosing an engine

When you pair, **Pair a computer** asks what to **Install and configure**.
**Automatic**, the default, uses the agents already on the computer and installs
opencode if there are none. You can also name one to be installed. On the command
line it is `galopin enroll --engine auto`, `goose`, `vibe` or `opencode`; without
`--engine`, a computer paired before keeps its choice. The
[desktop app](agent-machines.md#on-a-mac) asks when you add coding agents.

For each agent galopin runs the first it finds of: the binary named by
`GALOPIN_GOOSE_BIN` or `GALOPIN_VIBE_BIN`, the pinned copy beside galopin
(`galopin engine install goose` or `vibe`), and your own install. Your own
install is never updated or changed, and galopin writes its configuration
elsewhere. A version newer than the tested one runs, with a warning on the
computer's card; an older one is not run, and the card says which version is
needed. An agent installed while galopin runs is found within a minute or so.

On the **Computers** page, a computer's **Agents and profiles** block lists its
agents, with their versions and any problem. An agent's **⋯** menu has **Make
default**. New sessions, [delegate profiles](agent-delegation.md#delegate-profiles)
and [schedules](schedules.md) can each name another one.

**Refresh models**, in the same menu, reads an agent's models again, for example
after your administrator added one. Nothing restarts, and running sessions go on.
Opening a session's model menu does it too when the list is over a minute old,
except for goose and Vibe on your own settings: use the menu, or start a new
session. If you start opencode with your own `OPENCODE_CONFIG`, new gateway models
appear in it once galopin restarts. So does a change to a model you already
have, such as its context size, where opencode also loads a project's own setup.

A computer in a container and a cloud environment run opencode only. This needs
an up-to-date galopin: an older one runs the single agent it was paired with.

## Cerea's settings or your own

Each agent runs on one of two:

- **Cerea's settings**: your gateway's models, and galopin makes the agent ask as
  the session's permission step says.
- **Your own settings**: the agent as you run it in a terminal, with its models,
  accounts, rules, connectors and skills. It asks only when your settings say so,
  so it may edit files and run commands without asking. galopin writes nothing
  into your settings. **Plan** still holds for opencode; it is not offered for
  goose and Mistral Vibe, whose own "always allow" would get past it.

Your own settings need a computer paired with **Force Pystino models** off, and
an administrator who allows models outside Pystino. There, an agent found for the
first time starts on your own settings; the others keep Cerea's. Change it from
the agent's **⋯** menu on the **Computers** page. If the administrator turns
outside models off, every agent goes back to Cerea's settings at once, and a
running turn is stopped.

## Sessions and your terminal

An agent keeps its sessions in its own usual place, so a session started in a
terminal is listed in Cerea when its folder is one of the computer's workspaces,
and the other way round. Sessions an older galopin kept apart are copied there
once; the old copy is kept, renamed with `.carried`.

**Work in one place at a time.** If a session seems to be in use in a terminal,
Cerea says so before it sends. For opencode and goose you can continue anyway;
goose can then lose one of the two answers. Vibe locks an open session: close it
in the terminal first. Cerea lets go of a Vibe session a minute after its last
use; on your own Vibe settings it keeps one that ran a shell command or a
subagent, since closing it would end a command still running. Such a session
stays locked, so a terminal cannot open it, until galopin or Vibe restarts.

What you did in the terminal shows in Cerea when you next open the session or send
in it.

## Cerea's tools in a terminal

**Add Cerea's tools**, a button on an agent's line on the Computers page, adds one entry, `cerea`, to the
agent's own settings: a galopin command the agent starts, so no secret is written
there. Started in a terminal, the agent then has the computer's connectors, and
your Cerea connectors while `galopin run` or the service runs. While it runs, the
computer's connectors run there too; with it stopped they run in the agent, where
a variable `mcp.json` names (`${VAR}`) must be set in the terminal. In a session
started from Cerea the entry gives no tools, so none appears twice.
The agent calls them under its own rules, not Plan, Ask or Allow. A file it wants
to show you, it names by its path. **Remove Cerea's tools** takes the entry out.
An entry of that name that galopin did not write is left alone.
goose keeps the tools a session started with, so they come with its new sessions.

## opencode

**Needs:** opencode 2 (tested with 2.6.0; see
[installing](galopin.md#installing)).

On Cerea's settings, galopin writes its own `opencode.json` for the gateway, so your
`~/.config/opencode` is left alone, though your global config still applies. Only
your gateway's models are offered. `--allow-opencode-provider` keeps opencode's own
providers and offers their models too, including opencode's free models.

Every agent and tool follows the session's [permission step](agent-permissions.md),
including custom agents and tools added by plugins. If galopin cannot confirm
that for a folder, it sends nothing and says so; its log says why.

opencode's own automations are off in galopin's sessions: Cerea's
[schedules](schedules.md) do that job.

### A repository's own setup

A cloned repository is someone else's input. It can carry an `opencode.json`, an
`.opencode/` folder (commands, agents, plugins, connectors) and an `AGENTS.md`.
galopin **loads** them, as opencode itself would.

With **Force Pystino models** on (the default), galopin pins the gateway, so a
repository's settings cannot redirect your prompts: a request to another address
stops with an error, and attempts are logged. opencode's image, video and
classify tools are not available then.

A computer paired before this, keeping opencode's own providers, goes on ignoring
a repository's setup until it is paired again.

!!! warning

    Plugins run as you, with everything your account can reach, as soon as a
    session starts. With **Force Pystino models** off, a repository's settings
    can also send your prompts and attached files to another server. Open only
    projects you trust.

### Skills from your own folders

opencode offers every session the skills in `~/.config/opencode/skills/`,
`~/.claude/skills/` and `~/.agents/skills/`, including skills synced from a
Claude account. Some need tools opencode does not have. To keep one out of agent
sessions, move it out of those folders.

## goose

**Needs:** the pinned release (the installer's `-s -- --engine goose`).

On Cerea's settings, goose runs with galopin's own configuration, never your
`~/.config/goose`, using your gateway's models. Keyring and telemetry are off, and your shell's provider
keys are not passed to it.

**What works:** approvals, changes, history, model choice, connectors, the task
list, `ask_user` questions, `/compact`, and context and cost.

**What does not:** subagents and steering (a message you send mid-turn waits and
goes when the turn ends). The context meter updates after a `/compact` at the
next turn.

Sessions go into your normal goose store, so goose Desktop and the editor
extension show them. A turn you run in goose Desktop skips Cerea's rules and
approval model log. On Cerea's settings, sessions cannot read your own goose
settings.

Opening a session, also only to read it, starts the extensions saved in it,
the programs of its connectors included.

On Cerea's settings, a session started elsewhere, and the subagents in it, are
put on the gateway's provider, one of Pystino's models and the asking mode
before they are loaded. A session that cannot be is not opened, and says so.
goose may still ask the session's former provider for its list of models while
it opens the session. A session that stopped in the middle of a turn in the
terminal, at an approval or a tool still running, is not opened, because goose
would go on with that turn: continue it in the terminal first. One cut short
while Cerea ran it opens as before.

A recipe can make goose run things without asking, so on Cerea's settings:

- A session whose recipe, or a subagent's, checks its own work (`retry`) can be
  read and not continued: continue it in the terminal.
- A session whose recipe brings extensions of its own that are programs is not
  opened.

goose's own delegation works for plain tasks. On Cerea's settings:

- goose can hand work to a subagent with instructions, not with a recipe or an
  agent file. On your own settings it can.
- A delegation that names another provider is not run.
- A subagent can be continued only in the session here that started it, until
  galopin restarts. One a terminal left unfinished continues on your gateway's
  model and asks.

A delegation that is not run says why on its card.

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

Unless you pass `--no-connectors`, it also adds a **Cerea connectors** extension,
a galopin command that goose starts (no secret in goose's settings):
the computer's own connectors, and those in **Resources → Connectors for agents** while **Apps on my computers may use these connectors too** is
on. goose approves these calls itself; Plan, Ask and Allow do not apply. Each is
recorded in the approval model log.
**Add Cerea's tools** on goose ([above](#cereas-tools-in-a-terminal)) adds the same
extension without the provider.

For a goose in a terminal that needs nothing running, use
[`galopin launch goose`](galopin.md#galopin-launch).

## Mistral Vibe

**Needs:** [uv](https://docs.astral.sh/uv/) and the pinned release (the
installer's `-s -- --engine vibe`). Every package is checked against a hash.
Mistral Vibe can't be installed on Intel Macs: a package it needs has no ready-made build for them.

On Cerea's settings, Vibe runs with its own home, never your `~/.vibe`, on your
gateway's chat models.
Choose a model with a context window of at least 40,000 tokens: Vibe can't work with less, and a
long session on a smaller model can end with an error from the provider.
Telemetry, update checks and Vibe's own connectors are off.

**What works:** approvals, changes, history, model choice, connectors, the task
list, `ask_user` questions, **thinking effort** (for reasoning models: the levels
the gateway declares for the model among low, medium, high and max, or low, medium
and high when it declares none; the level you choose is kept for each session), rollback (`/undo`,
retry, which list the files to be restored first), **Fork from here**, and subagents as task cards.

**What differs:**

- A message you send mid-turn waits; **Stop** drops what waits.
- Rollback is final: there is no `/redo`.
- A subagent shows its task and, if Vibe reports it, its answer, but no timeline.
- Sessions are the ones your own Vibe lists.

Vibe sessions see the skills in your `~/.agents/skills/`, `~/.claude/skills/` and `~/.vibe/skills/`
(or `skills/` in your `VIBE_HOME`). For a name used twice, `~/.agents/skills/` wins. A repository's
skills (`.vibe/`, `.agents/`, `.claude/`) are not loaded.

Beside the delegation skill that every agent gets, galopin adds `cerea-tools` to its Vibe home. Vibe tells a model only the name of
galopin's tool group, so the skill says what the tools are for: showing you a file as an artifact,
asking you a question, other sessions, schedules, connectors and reading documents. Neither is there
when agent tools are off on the computer.

A Vibe session can read the files bundled with a skill in `~/.vibe/skills/`, one file at a time; a
command cannot use them, and opencode sessions cannot read them. Put a skill with scripts to run in `~/.agents/skills/` or `~/.claude/skills/`.

A repository's own `.vibe/` is never loaded. Its `AGENTS.md` (or `CLAUDE.md`, up
to 32 KiB) is read, and a change to it reaches the next session.

### Using your own Mistral plan

You can run a Vibe session on your own Mistral subscription. The models Mistral offers in
Vibe on your plan then appear next to your gateway's, each marked **(your Mistral
account)**, and you choose per session. A gateway model with the same name stays a separate entry, billed to the
gateway.

**Needs:** a Mistral account, and galopin installed from the command line. The desktop
app does not offer these options. The sign-in is kept in the computer's **system
keyring** (macOS Keychain, or GNOME Keyring on Linux). A Linux computer without one, such
as a server, keeps it in files that only your user can open:
[read what that means](#mistral-sign-in-on-a-server).

1. **Not paired yet:** in **Pair a computer**, open **Advanced**, choose **Mistral
   Vibe** as the coding engine, tick **Keep Vibe's own providers**, and run the command
   it prints.

   **Already paired:** stop galopin first (Ctrl-C, or `galopin service uninstall`),
   then run:

   ```sh
   galopin engine install vibe
   galopin enroll --engine vibe --allow-opencode-provider
   ```

2. Sign in to Mistral:

   ```sh
   galopin launch vibe -- --setup
   ```

   Choose **Set up Mistral AI**, then **Launch browser**, or **Sign in with a device
   code** over SSH: it gives you a link to open in any browser. Signing in from inside
   `galopin launch vibe`, or in your own Vibe on the same computer, does the same.

3. Start galopin again with `galopin run` or `galopin service install`, which also
   restarts a service that is running. Give any options you had after `--` again. The
   Mistral models are listed only once galopin finds a sign-in.
4. In the panel, click **Confirm this computer** if it is pending (a computer
   paired with the command from **Pair a computer** is not). Then start a
   **New session** on it and pick a model marked **(your Mistral account)** in the
   model picker. Your gateway's model stays the default.

galopin asks Mistral for the list when it starts and every 30 minutes, so a new model or
another plan shows up by itself. To see it now, use **Refresh models** on the **Computers**
page, or run `galopin models refresh`, which also names
the models that need a higher plan. If the list cannot be read, the last one is used; if
there is none, galopin says so and lists four usual models, which your plan may not include.

In a terminal, [`galopin launch vibe`](galopin.md#galopin-launch) offers the same models,
with the same sign-in and the same web search setting. There Vibe itself asks before each search.
If it says that your Mistral sign-in has expired, or finds none, do step 2.

#### Other providers in your own Vibe config

With **Keep Vibe's own providers**, the providers you set up in your own Vibe
(`[[providers]]` and `[[models]]` in `~/.vibe/config.toml`) work in agent sessions and in
`galopin launch vibe` too. Their models are marked **(your NAME provider)** and are billed by
that provider, not by your gateway. No Mistral sign-in is needed for them.

- Keep the provider's key in `~/.vibe/.env`, under the name in `api_key_env_var`, or let the
  provider's `credential_command` print it. A key that is only exported in your shell is not used.
- A provider whose key is not found is left out: `galopin models refresh` says which and why.
- Changes show up within 30 minutes, or after **Refresh models** or `galopin models refresh`.
- Nothing else in your Vibe config is used. Changes you made to the built-in `mistral` provider
  are not either.

#### Mistral sign-in on a server

Without a system keyring, or with a locked one on a computer with no screen, Vibe keeps the
sign-in in `~/.vibe`: `oidc_tokens.json` for an account, `.env` for an API key. galopin uses
the same files, for agent sessions and for `galopin launch vibe`. Both have mode 600.

- **What protects it:** the agent's file tools cannot read `~/.vibe`, a command that names
  it asks you first on Ask and Auto, and galopin never puts the sign-in in the environment
  of the commands the agent runs.
- **What stays exposed:** those commands run as your user. On Allow, or in a command you
  approve, nothing stops them from reading these files and using your Mistral account.
- **To remove it**, sign out as below, or delete the two files, then restart galopin.

**What it uses.** Requests go from your computer straight to Mistral. They are
billed to your Mistral account, and your gateway's quotas, usage reports and
privacy rules do not apply to them. Sessions on your gateway's models work as
before.

Pro, Max and Team plans have
[two monthly allowances](https://docs.mistral.ai/admin/billing-usage/subscriptions#included-monthly-usage),
one for Vibe and one for the API. Free mode has only the Vibe one. On Pro and Max,
Vibe usage also has a weekly limit. Mistral says that Vibe usage counts towards
the first, and third-party coding tools towards the second. It does not say which
applies when another program drives Vibe, as galopin does. To find out for your
account, compare your usage in Mistral's admin panel before and after a session.
If the session offers `/usage`, it shows how much of the Vibe allowance is used.
When an allowance runs out, requests stop, or draw on your prepaid credits if you
turned on pay-as-you-go.

**If it does not work:**

| What you see                          | What to do                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------- |
| The Mistral models are not listed     | Do steps 2 and 3. Still missing: do step 1, or read why in galopin's log                    |
| "Vibe has no working Mistral sign-in" | Do step 2, then step 3. Vibe remembers a missing sign-in until it restarts                  |
| A Mistral model is refused            | Your plan may not include it: run `galopin models refresh`, then choose a listed model      |
| "may not include this model"          | Mistral refused the model for your account: pick another, or check your plan                |
| It worked until you enrolled again    | Every enroll reads `--allow-opencode-provider`: leave it out and the provider is turned off |

**Good to know:**

- The plan is for your personal use under Mistral's terms: do not share the account.
- galopin does not pass on `MISTRAL_API_KEY`. A command the agent runs can still ask an
  unlocked keyring for your sign-in. On Ask, commands ask you first.
- An API key works too. In Free mode, use one made for the Vibe CLI: a key made in
  Mistral's Studio needs pay-as-you-go there.
- To change from your account to an API key, sign out first with
  `~/.local/bin/galopin-vibe/venv/bin/vibe logout`: while it finds both,
  galopin's Vibe uses the account. After any change, restart galopin.
- **Web search.** With your own providers kept, Vibe can search the web with your Mistral
  account, whichever model the session uses. Each search follows the
  [**Fetch or search the web**](agent-permissions.md) rule: Plan refuses it, Ask shows you the
  query, Allow runs it, and Auto runs it. It needs the sign-in above. To turn it off, run
  `galopin policy set --no-vibe-search` on the computer.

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
