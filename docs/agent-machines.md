# Coding agents: getting started

!!! info "For users of the Agents panel"

    Pair your own computer and drive a coding agent on it from the chat. If you
    run the deployment, see [Running the Agents panel](code-panel.md).

**Computers** in the sidebar drives coding agents that run **on your own
computer**. Your code stays there. The agent sends what it needs to the model
through your gateway, and the chat shows you files and changes as you look at
them.

A small program called **galopin** connects the computer to the chat. It runs a
coding engine (opencode by default) and dials out to Cerea, so you open no port
on the computer. It works on Linux and macOS (on Windows, use WSL).

An administrator has to turn coding agents on for your deployment, and your
group has to be allowed to use them.

## Pair a computer in three steps

![The Pair a computer dialog with the command to run on the computer.](assets/screenshots/agents-pair-dialog.webp)

1. **Sign in to the chat once.** Pairing identifies you by the same account.
2. **Copy the command.** In the sidebar, open **Computers** and click **Pair** (or
   **Pair a computer** if you have none yet). Under **Options for this
   computer**, choose what to **Install and configure** (**Automatic** uses the
   [agents](agent-engines.md) already there, and installs opencode if there are
   none), then copy the command.
3. **Paste it in a terminal on the computer.** It installs galopin, signs you in
   and starts it. Your browser opens to sign in; a computer with no screen
   prints a link and a code that you can open on your phone. The computer then
   appears in the panel, ready to use: there is nothing to confirm.

The command works without confirmation once, if galopin starts within 10 minutes
of copying it, and only for your account, so do not share it. It also stops
working if you sign out, or remove or reject a computer: copy it again then. A
computer paired any other way, or after the command stopped working, appears as
**Pending**: click the green check (**Confirm this computer**). Nothing is sent
to it until you do. Use the red cross for one you did not expect.

Now add a **workspace** (a folder on the computer, by its full path) and start a
**session** in it with **New session**.

![A workspace screen: the workspace folder, a New session button, its sessions, and Terminal and Files at the top right.](assets/screenshots/agents-workspace-screen.webp)

Pairing allows the computer to run terminals, slash commands that run shell,
agent tools and background subagents, and to load each project's own opencode
setup:

- A repository's own setup can add commands and plugins that run as you, as soon
  as a session starts there. Open only code you trust.
- Where your administrator has enabled terminals, anyone who controls your Cerea
  session can run commands on the computer.

**Force Pystino models** stays ticked unless your administrator
[allows models outside Pystino](chat-admin.md#models-outside-pystino).

To turn one off, run `galopin policy set` on the computer. All the options are in
[Installing and running galopin](galopin.md#pairing-options-and-the-computer-policy).
To keep galopin running after you close the terminal, run the command under
**Keep it running** in the dialog (open **Pair** again if the dialog has closed):

```sh
~/.local/bin/galopin service install
```

## On a Mac

The **Cerea desktop app** runs galopin for you, keeps it running while the app is
open, and stays in the menu bar when its window is closed. Install it from
Terminal:

```sh
curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh
```

Open **Window**, **Show This Computer** (or Ctrl or Cmd+Shift+K) to pair and to
choose what the computer gives the chat.

The app pairs a computer for **connectors only** by default, and never installs a
coding agent on its own. To run agents:

1. In **This computer**, on the **Coding agents** row, click **Add coding
   agents** and choose the engine and options. goose and Mistral Vibe are
   installed for you; Mistral Vibe needs
   [uv](https://docs.astral.sh/uv/getting-started/installation/).
2. Confirm the computer under **Computers** in the sidebar.

The other rows are your [connectors](local-connectors.md), the app's own
[browser](browser-use.md) and the folders the chat may use (none until you add
one). Each profile has its own pairing and folders, and only the active profile
is connected. The app cannot run [Claude Code](agent-engines.md#claude-code-with-your-own-subscription):
that needs galopin installed from the command line.

## A disposable container

To let an agent install packages and run builds without touching your machine,
pair a container instead. It has galopin and opencode, plus Python, Node, a C
toolchain, git and `gh`.

1. In **Pair a computer**, choose **In a Docker container**.
2. Keep **Keep the pairing across restarts** ticked, unless you want a throwaway.
3. Copy the `docker run` command and run it in your project's folder. It prints a
   link and a code to sign in.
4. Add `/workspace` (your project) as a workspace. Confirm the computer first if
   the panel asks.

Closing the terminal stops the container. To run it in the background, restart it
or use Apple's `container` tool on a Mac, see
[Running in a container](galopin.md#running-in-a-container).

## Around the panel

![An agent session waiting for you: an edit approval card, the Plan, Ask, Auto and Allow selector and the pane buttons.](assets/screenshots/agents-session-waiting.webp#only-light)
![An agent session waiting for you: an edit approval card, the Plan, Ask, Auto and Allow selector and the pane buttons.](assets/screenshots/agents-session-waiting-dark.webp#only-dark)

**Computers** in the sidebar lists your computers, their workspaces and their sessions. A session
reads like a chat, with the permission setting and the model at the message box.
An inbox gathers every approval and question waiting for you. You can see and
revert what a session changed, browse and edit files, open a terminal, and check
context use and cost: see [The Agents panel](agents-panel.md). A session can hand
work to [helpers and other sessions](agent-delegation.md), and you can
[schedule](schedules.md) prompts to it. You can run
[goose, Mistral Vibe or Claude Code](agent-engines.md) instead of opencode.

## Permissions

Each session has one setting, in its composer. New sessions start on **Ask**.
[Permissions](agent-permissions.md) has the details.

| Setting   | What happens when the agent wants to act                                     |
| --------- | ---------------------------------------------------------------------------- |
| **Plan**  | it reads and plans; changes are refused                                      |
| **Ask**   | you get an approval card (reading the project does not ask)                  |
| **Auto**  | routine actions run; the rest goes to your approval model or to you          |
| **Allow** | everything runs, credential files and calls to your other computers included |

On **Allow**, only galopin's own files and what you denied on the computer are
refused.

## Where next

| To                                                      | Read                                         |
| ------------------------------------------------------- | -------------------------------------------- |
| install by hand, update, keep running or remove galopin | [Installing and running galopin](galopin.md) |
| use another engine or your own subscription             | [Coding engines](agent-engines.md)           |
| use files, the terminal and the diff pane               | [The Agents panel](agents-panel.md)          |
| get told when an agent needs you                        | [Notifications](notifications.md)            |
| run agents on a hosted computer                         | [Cloud environments](cloud-environments.md)  |
| use a computer's tools in chats, without coding agents  | [Local connectors](local-connectors.md)      |
