# Installing and running galopin

!!! info "For users who run coding agents on their own computer"

    Install galopin, choose what the computer allows, keep it running, update it
    and remove it. New here? Start with [Getting started](agent-machines.md).

galopin is one program that connects your computer to the Agents panel. It runs a
coding engine ([opencode](agent-engines.md) by default) and dials out to Cerea.
It is built for Linux and macOS, Intel and ARM. On Windows, use it inside WSL.

## Installing

The easiest way is the command in the **Pair a computer** dialog (in the sidebar,
**Computers**, then **Pair**). It installs galopin, signs in and starts it, with your
deployment's addresses and your options filled in.

To install by hand, use your deployment's own download, where `$CEREA_BASE_URL`
is the chat's address (for example `https://cerea.example.org/chat`):

```sh
curl -fsSL "$CEREA_BASE_URL/galopin/install.sh" | sh
~/.local/bin/galopin enroll --cerea "$CEREA_BASE_URL"
~/.local/bin/galopin run
```

The installer picks the binary for your system, checks it against the published
checksum, refuses to install on a mismatch, and puts it in `~/.local/bin`
(`GALOPIN_INSTALL_DIR` changes that). On macOS it also clears the quarantine
flag. It needs `curl` or `wget`, and `sha256sum` or `shasum`. The dialog's
**Download manually** lists the binaries and `SHA256SUMS`. With Go 1.24 or newer
you can also build from the repository: `agent/packaging/build-dist.sh ~/galopin-dist`.

The engine is separate:

| Engine       | How to install it                                                                                    |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| opencode     | keep **Install and configure** on opencode, or add `-s -- --with-opencode` to `sh`                   |
| goose        | add `-s -- --engine goose` to `sh`, or `galopin engine install goose`                                |
| Mistral Vibe | add `-s -- --engine vibe`, or `galopin engine install vibe` (needs [uv](https://docs.astral.sh/uv/)) |

galopin is tested with opencode 2.6.0. You can install it yourself with
`npm i -g @opencode/cli@2.6.0`. A newer opencode usually works. Moving from
opencode 1.x is a reinstall that may not keep your history: back up
`~/.local/share/opencode/opencode.db` first.

`enroll` asks your Cerea for the sign-in settings, then opens your browser (or
prints a link and a code), and asks which billing group to use if you have
several. If the sign-in address is on a different domain from your Cerea, it asks
you to confirm.

With the command from **Pair a computer** there is nothing else to confirm. That
command gives `enroll` a one-time code in the environment variable
`GALOPIN_PAIR_CODE`, which works once, within 10 minutes of copying the command,
and only for your account: do not share it. It also stops working if you sign out,
or remove or reject a computer. galopin keeps it beside its credentials until it
first connects. A computer enrolled another way, or after the code stopped working,
appears as **Pending** until you click **Confirm this computer**.

If `enroll` warns that model discovery failed, no model is available to you yet.
Ask your administrator for one, then run `galopin models refresh`.

### Signing in with GitLab

If your deployment uses GitLab to sign in, the default client does not exist
there, and signing in fails with _Client authentication failed due to unknown
client_. Your administrator sets this up once:

1. In GitLab, add an application that is **not confidential**, with scopes
   `openid profile email`, the device authorization grant enabled, and redirect
   URI `http://127.0.0.1/callback`.
2. In the kit, run `./configure --machine-client-id <Application ID>`, then
   `docker compose up -d`.
3. Pair with the dialog's command. It carries the new client id.

On GitLab, `enroll` uses the code and link even on a computer with a browser
(`--loopback` forces the browser).

## Running in a container

`ghcr.io/paoloviviani/galopin:<version>` is galopin with opencode in a throwaway
development container (Python, Node, `gcc`, `make`, git, `gh`, `ssh`, `rg`,
`jq`). It runs as user `galopin` (uid 1000) with no `sudo`, in `/workspace`. It
is for Intel and ARM, and the version matches your Cerea's. goose and Mistral
Vibe are not in it.

In **Pair a computer**, choose **In a Docker container** and copy the command.
It looks like this:

```sh
docker run -it --rm \
  --hostname sandbox \
  -v galopin-sandbox:/home/galopin \
  -v "$PWD":/workspace \
  ghcr.io/paoloviviani/galopin:<version> \
  start \
  --issuer 'https://cerea.example.org/authelia' \
  --gateway 'https://cerea.example.org' \
  --cerea 'https://cerea.example.org/chat' \
  --engine opencode \
  --default-group
```

Everything after `start` is `galopin enroll` flags. The `--hostname` is the
computer's name in the panel. Then add `/workspace`.

The command the dialog prints also carries a one-time code
(`GALOPIN_PAIR_CODE='…'` before `docker`, and `-e GALOPIN_PAIR_CODE`), so there
is nothing to confirm. Without it, or more than 10 minutes after copying the
command, confirm the computer in the panel first.

- **Restarting.** With the `-v galopin-...:/home/galopin` volume, run the same
  command **without `start` and the flags**: a paired container starts the agent
  by itself. Without the volume, everything is lost when the container stops.
- **In the background.** After it has paired once, use
  `docker run -d --restart unless-stopped` (the dialog prints it). Never add `-d`
  or `--restart` to the first run: a container that cannot sign in restarts in a
  loop.
- **Forgetting it.** Remove the computer in the panel and delete the volume
  (`docker volume rm galopin-<name>`). A container run with `--rm` still stays in
  the panel until you remove it there.
- **Git.** Pass `-e GH_TOKEN`, or run `gh auth login` inside, then
  `gh auth setup-git`.
- **A shell instead.** Name a command at the end: `... galopin:<version> bash`.

You can also enroll from environment variables instead of flags:

| Variable              | Meaning                                                    |
| --------------------- | ---------------------------------------------------------- |
| `GATEWAY_BASE_URL`    | your gateway's address; setting it starts the enrollment   |
| `CEREA_BASE_URL`      | the chat's address (default `$GATEWAY_BASE_URL/chat`)      |
| `OIDC_ISSUER`         | the sign-in address (default `$GATEWAY_BASE_URL/authelia`) |
| `GALOPIN_ENROLL_ARGS` | more `enroll` options, split on spaces, no quoting         |
| `GALOPIN_RUN_ARGS`    | more `run` options, split the same way                     |

```sh
docker run -it --rm --hostname sandbox -v "$PWD":/workspace \
  -e GATEWAY_BASE_URL=https://cerea.example.org \
  ghcr.io/paoloviviani/galopin:<version>
```

Keep `-it` on the first run: it prints the sign-in code and may ask for a
billing group.

`enroll` refuses `--no-terminal` and the other options that turn something off,
so a container started with one of them in `GALOPIN_ENROLL_ARGS` stops. Remove
it there. To turn something off, pair with the `-v galopin-...:/home/galopin`
volume, then change the policy on that volume and restart the container:

```sh
docker run --rm -v galopin-<name>:/home/galopin \
  ghcr.io/paoloviviani/galopin:<version> galopin policy set --no-terminal
docker restart <container>
```

### Apple's container on a Mac

On an Apple-silicon Mac with macOS 26, Apple's
[`container`](https://github.com/apple/container) tool runs the image with no
Docker Desktop. Install it from its releases page, then:

```sh
container system start
container volume create galopin-home
container run -it --rm --name my-mac-sandbox \
  -v galopin-home:/home/galopin \
  -v "$PWD":/workspace \
  ghcr.io/paoloviviani/galopin:<version> \
  start --issuer ... --gateway ... --cerea ... --default-group
```

Use the flags the dialog printed, and `--name` in place of `--hostname`. To
restart, run it without `start` and the flags. `container volume rm
galopin-home` forgets the pairing.

## Pairing options and the computer policy

**Pair a computer** asks what to **Install and configure**: **Automatic** (the
[agents](agent-engines.md#choosing-an-engine) already on the computer, with
opencode installed if there are none), opencode, Mistral Vibe, goose, or nothing
when opencode is already on the computer. A
[Claude Code](agent-engines.md#claude-code-with-your-own-subscription) installed
on the computer is offered beside them. **Advanced**
holds the billing group (when you have several), **Force Pystino models**,
**Workspace folders** and **Hide files**.

**Force Pystino models** can be turned off only where your administrator allows
models outside Pystino. With it off, agents found on the computer can run on
[your own settings](agent-engines.md#cereas-settings-or-your-own).

Pairing a computer, and pairing it again, allows terminals (8 at once), slash
commands that run shell snippets, agent tools and background subagents. Pairing
again says what it turned on. Each project's own opencode setup is always loaded.
To turn one of the others off, use `galopin policy set` on the computer: see
[Changing the policy later](#changing-the-policy-later). What a session may do
is its [Plan, Ask, Auto or Allow setting](agent-permissions.md).

| Flag                                 | Default           | What it does                                                                             |
| ------------------------------------ | ----------------- | ---------------------------------------------------------------------------------------- |
| `--engine auto`, `goose` or `vibe`   | opencode          | which [agent](agent-engines.md) to pair with; `auto` takes what is installed             |
| `--default-group`                    | off (dialog: on)  | bill to your default group                                                               |
| `--group NAME`                       | asked             | bill to this group                                                                       |
| `--allow-opencode-provider`          | off               | keep the engine's own providers (opencode or Mistral Vibe): **Force Pystino models** off |
| `--workspace-root PATH` (repeatable) | anywhere          | workspaces only under these folders; the **Add a workspace** field leads you to them     |
| `--file-deny GLOB` (repeatable)      | none              | hide matching files in the file browser                                                  |
| `--deny CLASS` (repeatable)          | none              | always refuse a class: see below                                                         |
| `--safe-dir PATH` (repeatable)       | caches and `/tmp` | outside folders that count as inside; replaces the list                                  |
| `--no-safe-dirs`                     | caches and `/tmp` | every outside folder asks                                                                |
| `--no-remote-upgrade`                | upgrade allowed   | no **Upgrade** button for this computer                                                  |
| `--allow-remote-upgrade`             | allowed           | turns the button back on                                                                 |
| `--connectors-only`                  | off               | no coding agent, only [local connectors](local-connectors.md)                            |

`enroll` refuses the options that used to turn something off (`--no-terminal`,
`--no-command-shell`, `--no-agent-tools`, `--no-background-subagents`,
`--max-terminals` under 8, `--no-vibe-search`): pair first, then use
`galopin policy set`. With `--connectors-only` they are accepted and ignored.

You can always browse and edit the workspaces of a computer that runs coding
agents from Cerea (see [Files](agents-panel.md#files)). To keep its folders out
of Cerea, pair it with `--connectors-only`. The old options `--no-files`,
`--no-file-write` and `--allow-file-write` are still accepted, so that old
commands run, and do nothing. `--no-terminal` and `--deny` do not stop you from
editing files or committing from Cerea (a commit runs the repository's own
hooks); `--connectors-only` does.

The file browser hides only what **Hide files** names: private keys, credential
files and `.env` files show in it. Those files are not handed to a model unless
you choose the file yourself: shared folders, `@file` in a slash command and
files an agent sends to be read or transcribed refuse them. This prevents
accidents. It does not stop the agent, which can read files with a shell command.

Every file operation from Cerea refuses galopin's own files (its settings,
its credentials and the files holding a secret it issued), reading and
downloading included, also when a workspace holds them.

The `--deny` classes are `edit`, `command`, `web`, `outside`, `secrets`,
`agents` and `tools`. A denied class is refused whatever the session's setting,
Allow included. Use it if you do not fully trust the server.

The default safe folders are `/tmp`, the temporary folder and the toolchain
caches (such as `~/.npm` and `~/.cache/pip`), never the whole `~/.cache`. The
agent can also write into them, so it can poison a build cache.

The connection flags are `--cerea` (the chat's address, keep its `/chat`),
`--issuer`, `--gateway`, `--client-id`, `--device` or `--loopback` (force the
sign-in method), `--device-endpoint`, `--output` (the opencode config file,
**replaced whole**, so never your own `opencode.json`), `--creds`,
`--shim-port` (default 41871), `--no-discover`, `--group-choice-cmd` and `--yes`
(never prompt).

### A Mac with the Cerea app

The Cerea app for Mac has its own pairing for the Mac. If galopin has none of
its own there, or only one that was removed in Cerea, `galopin enroll <Cerea>`
in Terminal adds coding agents to the app's entry, so the Mac stays one computer
in Cerea. For a separate entry, pass `--creds` with another file.

Sign in with the account the app uses; another account is refused, because the
app's shared folders belong to that entry. If the app is running galopin,
`enroll` asks to stop it while you sign in (with `--yes` it does not ask).
Afterwards, open the app, which runs galopin (press **Start** or **Try
Again** if the Mac stays offline). With the command from **Pair a computer** there
is nothing to confirm; otherwise confirm the computer under **Computers**. If the app has more than
one account or server for the same Cerea, `enroll` lists their files: pass the
one you want with `--creds`.

Later `galopin` commands without `--creds` use the app's pairing too, as long
as it is the only one there with coding agents. The app runs galopin itself, so
`galopin run`, `serve` and `service install` refuse. If the app's entry already
has coding agents, change them in the app, under **This Mac**.

### Changing the policy later

```sh
galopin policy show
galopin policy set --no-terminal
```

`policy set` only tightens: `--no-terminal`,
`--max-terminals N`, `--no-command-shell`, `--no-agent-tools`,
`--no-background-subagents`, `--no-remote-upgrade`,
`--no-vibe-search`, `--file-deny GLOB`, `--deny CLASS` and `--no-safe-dir PATH`. One more,
`--no-relayed-coordination`, stops your other computers from using this one's
sessions. It can also lift a deny (`--no-deny`). A new deny or a removed safe folder applies within
seconds; restart `galopin run` for the rest, `--no-deny` included.

Enrolling again keeps the policy and changes what you name, with one exception:
it turns terminals, slash-command shell, agent tools and background subagents on
again, and says so. To loosen something else, use `--allow-remote-upgrade` or
`--safe-dir PATH`; `galopin reset` puts the whole policy back to the defaults (it
asks first, and a running agent needs a restart).

One flag is read each time: repeat `--allow-opencode-provider` to keep the engine's own
providers and models, or they are turned off.

Enrolling again also keeps your sign-in settings, and the billing group and the engine
unless the command names them (the dialog's command always does), but the computer
gets a new identity, except when you add coding agents to a connectors-only one.
Either way, the command from **Pair a computer** needs no confirmation; without it,
confirm the computer again in the panel. Stop the running galopin
first. For new models, do not enroll again: use
[**Refresh models**](agent-engines.md) on the **Computers** page, or run
`galopin models refresh`. Neither needs a restart.

## Keeping it running

`galopin run` stops when its terminal closes. A service starts it at login and
restarts it if it stops. It is optional.

```sh
galopin service install      # install, enable and start
galopin service status       # running? starts at login? where is the log?
galopin service restart      # stop and start again
galopin service uninstall    # stop and remove
galopin status               # how galopin runs here, and how to stop it
```

The dialog's **Keep it running** step gives the same command. If `galopin` is not
on your PATH yet, use `~/.local/bin/galopin`.

- **Linux:** a systemd user service. It stops when you log out unless lingering
  is on: `loginctl enable-linger "$USER"` (may need `sudo`). Log:
  `journalctl --user -u galopin -f`. Over SSH, if `systemctl --user` says it
  cannot connect to the bus, run
  `export XDG_RUNTIME_DIR=/run/user/$(id -u)` first.
- **macOS:** a LaunchAgent. Log: `~/Library/Logs/galopin.log`. If you use the
  desktop app, it already keeps galopin running: do not add the service.
- **Containers:** no service, run the container with `--restart unless-stopped`.

To pass options to `run`, put them after `--`:
`galopin service install -- --machine-name build-box`. Running `install` again
updates the service. The Agents panel shows how each computer runs next to its
name; its **···** menu has **How it runs…**.

Only one galopin can run for a pairing. A second one stops with "another galopin
is already running with this pairing".

## Updating and upgrading

A new galopin comes with your deployment. Cerea flags a computer whose
galopin is behind, and features that need a newer one say so. You never pair
again to update: the computer keeps its pairing and policy.

**From the sidebar or the Computers page.** If the computer is online and galopin runs as its systemd user
service, its card shows **Upgrade**. galopin restarts and is offline for about a
minute. Only the owner sees the button. The button lets Cerea make the computer
run the installer it serves, so it is off on a computer that denies both the
terminal and slash-command shell (`--allow-remote-upgrade` turns it on), and
`--no-remote-upgrade` turns it off anywhere.

**From a terminal outside galopin:**

```sh
curl -fsSL "$CEREA_BASE_URL/galopin/install.sh" | sh -s -- --upgrade
```

or `galopin upgrade` (`--yes` skips the question, `--show` prints the installer
and runs nothing). Both download and check everything first, stop galopin, back up
its settings and opencode's database, install the new galopin and the engine it
installed, and start the service again. A galopin you started by hand in a
terminal is not stopped unless you add `--stop`.

Backups go to `backups/` in galopin's folder (the last three are kept). The old
binary stays beside the new one as `galopin.prev`. If an upgrade fails, the script
prints how to roll back; one started from inside galopin (the button, or an agent's
terminal) logs to `backups/upgrade-<date>.log`.

How it depends on your setup:

| Setup                       | How to update                                                   |
| --------------------------- | --------------------------------------------------------------- |
| systemd service             | the button, or `--upgrade`                                      |
| `galopin run` in a terminal | `--upgrade --stop`, then start it again                         |
| macOS service               | `galopin service uninstall`, upgrade, `galopin service install` |
| Cerea desktop app           | install the new app                                             |
| Docker                      | `docker pull` the new image and recreate the container          |

Plain `curl ... | sh` (without `--upgrade`) only replaces the binary: restart
galopin yourself afterwards (`galopin service restart`).

## Sign-in problems

Run `galopin auth status` to see the account, billing group, token expiry and
whether the computer is revoked.

### Sign-in expired

If the agent says your enrollment expired (after a redeployment, for example):

```sh
galopin auth login
```

You keep the same computer and settings, and a running galopin picks the new
sign-in up without a restart. A computer **revoked** in the panel cannot sign in
again: pair it again.

### Too many requests

`temporarily_unavailable: Too many requests` means the sign-in server is limiting
requests. Your sign-in is fine. galopin waits (from 30 seconds up to 10 minutes)
and retries by itself, so wait. It happens more often when two galopins share one
pairing: keep one.

To raise the limit (administrators), the kit's Authelia already sets 120 requests
a minute, 600 in 10 minutes and 2000 an hour. If you edited
`authelia/configuration.yml` yourself, add this and run
`docker compose up -d --force-recreate authelia`:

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

With another identity provider, check its own limits.

### Billing group

```sh
galopin auth group                # show the group and list the others
galopin auth group NAME           # bill this computer to NAME
galopin auth group --default      # follow your default group in the console
```

`--default` needs a default group set in the console. Restart `galopin run` to get
the new group's model list.

## galopin launch

`galopin launch` starts your own opencode, goose, Mistral Vibe or Claude Code in
the current folder, through your gateway, without the Agents panel. You need to
have enrolled.

```sh
galopin launch opencode
galopin launch claude -- -p "explain this repository"
```

Arguments after `--` go to the tool. `--model` picks a model for goose, Vibe and
Claude Code (`--small-model` for Claude Code's small model). Your shell's provider
keys are removed, so they are never billed by accident.

If you paired the computer with Vibe and chose **Keep Vibe's own providers**,
`galopin launch vibe` also offers the models of
[your own Mistral plan](agent-engines.md#using-your-own-mistral-plan), marked **(your
Mistral account)**, and Vibe's web search, once you are signed in to Mistral
(`galopin launch vibe -- --setup`). Those are billed to your Mistral account. Vibe
starts on the gateway's model; **Default** in its `/model` list is a model on your account, usually Mistral Large 4.

!!! warning "Not supervised"

    A launched tool asks for approval in its own terminal, with its own rules.
    galopin's protections, Plan, Ask and Auto, and the approval model log do not apply.

| Tool         | Your own settings                                            |
| ------------ | ------------------------------------------------------------ |
| opencode     | your global opencode config and `opencode auth` still apply  |
| goose        | your config and extensions are not loaded; history is shared |
| Mistral Vibe | your `~/.vibe` is not used; sessions are not kept            |
| Claude Code  | your permissions, hooks, MCP servers and memory apply        |

Claude Code goes through the gateway's Anthropic-compatible address; some of
Anthropic's own server tools, such as web search, may not work there.

Every launched tool also gets your **Cerea connectors**, as one extra server
called `cerea-connectors`: the computer's own, plus those in **Resources → Connectors for agents** while **Apps on my computers may use
these connectors too** is on. Cerea's need a running `galopin run`. Each call is
approved by the tool's own rules.

For a shorter command:

```sh
galopin setup claude              # adds a claude-galopin command
galopin setup claude --remove
```

The tool's own command stays yours. In 0.104.0 and older, `--default` could replace it:
to undo that, take the `galopin-shims` line out of your shell profile. `--remove` also deletes
the files it left; those made by the desktop app's switch are removed in the app.
`galopin setup goose --desktop` wires [your own goose app](agent-engines.md#your-own-goose).

## Removing

To remove one computer from Cerea: in the Agents panel, the computer's
menu, **Remove computer**, or **Resources → Local connectors**,
which lists every computer that offers connectors. A running galopin then revokes its
own sign-in and stops. Cerea also asks the identity provider to end that sign-in, also when the
computer is off; whether and when that ends it depends on the provider (one without a revocation
endpoint is not asked), so for a lost computer end the sign-in there too. Pairing it again makes a new computer.

To remove galopin completely, do it in this order:

1. **Remove the computer in Cerea** while it is still on.
2. **Remove the service:** `galopin service uninstall` (or stop `galopin run` with
   Ctrl-C).
3. **Undo changes to other tools:** `galopin browser disable --remove-profile`
   (takes away the browser connector, and deletes the profile and saved logins an older galopin's
   browser left), and
   `galopin setup TOOL --remove` for each tool you set up (for goose,
   `galopin setup goose --desktop --remove`).
4. **Delete the binaries:** `~/.local/bin/galopin`, `galopin-goose/` and
   `galopin-vibe/` beside it. Delete `~/.opencode/bin/opencode` only if the
   installer put it there and you use it nowhere else.
5. **Delete galopin's folder:** `~/.config/galopin` on Linux,
   `~/Library/Application Support/galopin` on macOS. Copy `mcp.json` first if you
   want your connector list. The folder also holds the copies of files a chat
   replaced, kept for [Undo](connectors.md); they go with it. Use `rm -r`, which does not follow the link to your
   goose sessions.

Your projects, your own opencode and goose settings and your goose sessions stay.

### The retired connector app

The old **Cerea connector** menu-bar app is no longer released. Remove the Mac
in Cerea, quit the app, delete **Cerea connector** from Applications and
`~/Library/LaunchAgents/org.cerea.connector.plist` (and
`org.cerea.galopin.plist` if present). Then install the
[desktop app](agent-machines.md#on-a-mac).

## How it works

galopin signs in as you and keeps the sign-in in `credentials.json`, readable only
by you. The engine never sees your token: it talks to a small proxy on your
computer (port 41871), which adds a fresh token and your billing group. galopin
opens one outgoing connection to Cerea, so nothing listens for the internet.
Revoking your account cuts both within one token lifetime.

| What                                   | Where it lives                                 |
| -------------------------------------- | ---------------------------------------------- |
| your code and the session's transcript | your computer                                  |
| the pairing: name, computer id, owner  | the chat's database                            |
| prompts, replies, file contents        | in transit only, over your computer's own link |
| model spend                            | the gateway, against your account and group    |

galopin's folder also holds `audit.log`, a local record of terminal openings and
refused actions. It records no keystrokes or file content, and Cerea cannot
rewrite it. Only you can see and remove your computers.
