# The Agents panel

!!! info "For users using the Agents panel"

    How to drive the coding agents that run on your own computers. To connect a computer, start with
    [getting started](agent-machines.md). What an agent may do on its own is on
    [Permissions](agent-permissions.md), and handing work to other sessions is on
    [Delegating work](agent-delegation.md).

**Computers** in the sidebar lists your computers and drives the coding agents on them. The
agent runs on your computer under galopin and your code stays there: the chat shows you files and
changes as you look at them.

![An agent session waiting for you: an edit approval card, the Plan, Ask, Auto and Allow selector and the pane buttons.](assets/screenshots/agents-session-waiting.webp#only-light)
![An agent session waiting for you: an edit approval card, the Plan, Ask, Auto and Allow selector and the pane buttons.](assets/screenshots/agents-session-waiting-dark.webp#only-dark)

![The Agents panel on a phone.](assets/screenshots/agents-phone.webp)

## In the sidebar

The sidebar has one list of your chats and agent sessions, newest first.

- To start a session, click the arrow beside **New chat**, then **New session**.
- A chat that started sessions shows **Needs you** or **Working** on its row.
- A session you started yourself has its own row, with its computer's name, for 30 days after it was
  last active, also when a chat sends it a message. While it needs you or works, its row says so
  instead.
- **All chats**, at the top of the sidebar, lists your chats without the sessions.

## Computers, workspaces and sessions

**Computers** in the sidebar is closed at first and shows how many are online. Open it with the arrow
at the end of its row; the sidebar remembers your choice. It lists your computers, each with its workspaces
(folders on that computer), each with its sessions. An offline computer shows **offline** and does
not hold up the others.

- **Add workspace** takes the full path of a folder on the computer. A computer set up with
  workspace folders accepts only folders inside them: the dialog names them and suggests the way there.
- **New worktree…** on a git workspace makes a second checkout on a new branch. Archiving that
  workspace can also remove the worktree (refused if it has uncommitted changes).
- A workspace screen shows its folder, a **New session** button, its sessions, and **Terminal** and
  **Files** at the top right.
- On the **Computers** page, an online computer has an **Agents and profiles** block, folded until you open it:
  its [agents](agent-engines.md) with their state, and its
  [delegate profiles](agent-delegation.md#delegate-profiles). Where it runs more than one agent, each session
  says which.
- A workspace lists its most recent sessions, and any that is working or waiting for you. **All sessions**
  shows the rest.
- Each computer's **⋯** menu (**Computer settings**) holds **How it runs…**, **Profiles** (with an older
  galopin) and
  **Never use the approval model** ([Permissions](agent-permissions.md#auto)).

A label next to a computer's name says how galopin runs there: **service**, **terminal**,
**container**, **Desktop app**, or **retired app** (install the desktop app instead). A computer
with an older galopin offers **Upgrade**, here and on the Computers page; see [Installing and running galopin](galopin.md).

You can also create a computer in the cloud, here or on the Computers page, where your deployment offers it; see
[Cloud environments](cloud-environments.md).

![A workspace screen: the workspace folder, a New session button, its sessions, and Terminal and Files at the top right.](assets/screenshots/agents-workspace-screen.webp)

## Sessions

Click **Computers** in the sidebar for the Computers page. It has **Pair a computer**, **New cloud
environment** (where your deployment offers it) and **New session**, then:

- **Waiting for you**: the sessions that wait for an answer.
- One block per computer, with its state and its **⋯** menu (the same as in the sidebar). Under it,
  each workspace with a new-session button (a terminal icon), its own **⋯** menu (also the same as in the sidebar)
  and its three latest sessions, plus any that is working or waiting; **All sessions** opens the workspace. Each session has its **⋯** menu
  here too, also under **Waiting for you**. A computer used only for [connectors](local-connectors.md) has one line.
- Offline computers come last, dimmed.

### Whose settings an agent uses

Under **Agents and profiles**, each agent says whether it uses Cerea's settings or your own. Where your
administrator allows models outside Pystino and the computer was paired for it, its **⋯** menu has
**Use my own settings** and **Use Cerea's settings**. While models outside Pystino are not allowed, a
computer paired to keep its own providers says so, and uses them again as soon as they are, without
pairing again.

- **Cerea's settings:** your gateway's models (and the providers the computer was paired to keep), and it
  asks as you choose in each session.
- **Your own settings:** the agent runs as it would in a terminal, with its own models, account and
  rules. It may edit files and run commands without asking. **Plan** still prevents changes with opencode;
  it is not offered for goose and Mistral Vibe.

**Add Cerea's tools** puts one entry in the agent's own settings, so that it also has your connectors when
you start it in a terminal. **Remove Cerea's tools** takes it out again.

### Sessions from a terminal

The sessions you start in a terminal, in a workspace's folder, show in Cerea too, and you can go on with
them from either side. Before Cerea sends to a session that may be open in a terminal, it asks. **Continue
here** sends anyway; Mistral Vibe has to be closed in the terminal first. A schedule, or a chat, never
sends over it: it reports the reason. **Delete session** deletes it on the computer, also for the agent in
a terminal.

![The Computers page: the sessions waiting for you, then each computer with its workspaces and latest sessions.](assets/screenshots/computers-page.webp){ loading=lazy }

Start a session from a workspace, or with **New session**. The dialog asks for a **Mode** (the
permission step, preset from your defaults), a model and an optional title. On a computer with several agents or
with profiles it also asks for the **Agent**: one of the agents, or a profile, which sets the agent and the model. Set your defaults under
**Resources → New coding sessions** (**Begin in** and **Model**). If the computer does not
offer your default model, the session uses the computer's own and says so. If the computer refuses
the session, the dialog stays open with the reason until you try again. A session that a chat starts takes its model
[in another order](agent-delegation.md#starting-agents-from-the-chat): the computer's default profile comes first.

**Plan** only reads, whichever agent the computer runs, and is not offered where that cannot be
guaranteed (goose and Mistral Vibe on your own settings). Where the agent has no plan agent of its own
(Mistral Vibe, goose), Plan is set as the permission step, and if the computer cannot set it the
session gets no prompt and you are told why. A schedule, or a chat starting a session, follows the
same rule.

An open session shows its own title at the top, with its workspace beside it where there is room.
Each step the agent takes is named in words ("Read cart.py", "Ran a command: npm test"), a command
with the start of what was actually run; open a step to see the
tool's own name, what it was given and what came back.

A session reads like a chat. A long one opens on its newest messages and loads earlier ones as you
scroll up. While a turn works, a model that is rate limited or overloaded shows "Retrying —" with
the reason beside **Stop**, and a provider's refusal shows its own text on the failed turn. Both need
a current galopin. The reason of a failed turn stays on it; an older galopin keeps some reasons only
until you reload the page or send the next message.

### Commands left running

An opencode agent can leave a command running in the background, and opencode moves a command there
by itself after 10 minutes. Until it ends, the session counts as working: it shows under **Working**,
a line under its title says how many commands are still running, and a chat that started it is not
picked up yet. You can keep typing. When the command ends, its result appears in the session
(**Command finished**, **failed** or **cancelled**, with **Show result**) and the agent carries on.

A command the agent starts to stay running, such as a development server, is only noted
("1 command was left running") and does not count as work. So is any command older than 6 hours.
**Stop** ends the current turn, not these commands: ask the chat that started the session to stop
it, or ask the agent. goose and Mistral Vibe report no background commands. This needs a current
galopin on the computer.

The last few sessions you had open reappear at once while they refresh; until then you cannot retry,
fork or answer a card there.

### The message box

- **Model** and, where the agent has custom agents, **Mode**. They apply to the whole session, not
  only to the next message. Only opencode has custom agents. For another agent **Mode** appears only
  while the session is in a mode other than its usual one (such as goose's chat mode), so you can
  leave it. Models from outside your gateway are hidden unless your administrator allows
  them and the computer was set up for it.
- **Plan · Ask · Auto · Allow**, the permission step, with a shield button for its details. See
  [Permissions](agent-permissions.md).
- Images and files: attach, drop or paste them, up to 10 per message and 30 MB each, when the agent
  takes them. A document goes to the agent as text. A voice recording is transcribed as in
  [chat](attachments.md).
- **Stop** ends the turn. It is the only thing that does: a refused or denied action does not.

You can type while the agent works. **Send** folds your message into the running turn; it waits
above the box as **Waiting for the agent to finish**, and you can cancel it until the agent takes it.
**Stop and send** interrupts first. An agent reached over ACP does not take mid-turn messages.

## Follow a session from a chat

A chat that started or prompted a session shows a card for it. **Follow here** opens the session beside
the chat (over it on a phone): its transcript, what it asks, **Stop**, and a message box that writes to the
agent. The chat stays where it was; **Close panel** on the card closes it again. Files, changes and the terminal are on the session's own page, with
**Open session**. An approval or question is answered on the newest card of the session, or in the side
panel while it is open.

![A session open beside the chat that started it, waiting for an approval.](assets/screenshots/chat-follow-session.webp){ loading=lazy }

## Needs you and notifications

Approvals and questions from all your sessions appear in one **Needs you** list, answerable where it
is. Answering anywhere clears it everywhere.

- At the top of the Computers page.
- As a bar at the top of every other page, collapsed ("2 waiting for you"), only while something waits.
- In a chat that started or prompted those sessions, on the session's card, with one line above the
  message box while something waits.
- In the sidebar, as **Needs you** on the row of the chat that started it, on the session's own row
  if no chat did, and under **Computers**.

To be told when the tab is closed, turn on
[notifications](notifications.md): an agent needs you, a long turn finished, a scheduled run ended
or a background task failed.

## The 7-day sign-in

Everything in the Agents panel needs a sign-in within the last **7 days**. After that you see one
card with a **Sign in** button, and no computers, sessions, terminals or counts. A terminal that is
open closes within a minute. Your computers keep working; you just cannot see or drive them.

While it lasts, nothing in the browser tells you that a session is waiting, and a session waiting for
approval does not proceed. For work you leave running for days, keep your sign-in current, or put the
session on **Allow** if you accept everything it may then do
([Permissions](agent-permissions.md)).

If your ordinary chat sign-in has expired, the card says you were signed out and signs you back in,
silently if your identity provider still knows you (with the bundled Authelia, tick **Remember me**).

## Slash commands

Type `/` at the start of the message box. The menu lists exactly what this session can run, and
filters as you type.

- **Panel** commands act in this page: `/compact`, `/undo`, `/redo`, `/model`, `/mode`,
  `/effort`, `/new` (each only where the agent supports it).
- **Project** commands (badge "from this repo") come from the workspace's repository. Running one **runs repository
  code on your computer**.
- **Computer** commands come from your user or computer configuration. **Skills** and **MCP** appear
  when the agent offers them.

A command with a shell icon runs shell commands from its definition. The first time you run a project
command, or one with shell, a sheet shows the exact shell lines and the files it reads. The browser
remembers your yes for that computer and that version of the command; a changed command asks again.

The computer can refuse a command and says why: it was set up without slash-command shell, the
command names a model the computer does not allow or reads a hidden file, the definition changed
since you approved it, or the agent is mid-turn. A command cannot move a session on **Plan** to a
more permissive agent. An older opencode shows the panel commands only.

A message that starts with a path, such as `/etc/hosts is wrong`, is sent as ordinary text.

## Task list

The **Tasks** pane shows the list the agent keeps, with its progress. The agent makes one only when
it decides to, so ask for it ("plan this with a todo list first"). It never needs approval.

## Review what the agent changed

Under the last answer of a finished turn, **Review changes** lists the files that turn changed. The
**Changes** button shows them for the whole session. Open a file to see it as hunks (full screen on a
phone).

- **Keep** marks a file or a hunk as reviewed. Nothing changes on the computer. Your marks follow you
  to other devices.
- **Revert** writes the file (or hunk) back on the computer, only when you click it, and only if the
  file still holds what the review shows; otherwise nothing is written and you are told to refresh.
  Reverting a file the agent created **deletes it**, after a confirmation.
- **Ask about this**, on selected lines, puts them in your message box as a quote. Nothing is sent.
- On a wide pane, **Hunks / Side by side** switches the view; Side by side is for reading, with Keep
  and Revert on whole files.

Limits:

- In a git folder the list includes what shell commands wrote, but **not ignored files**. Your index,
  stash and branches are not touched.
- Outside a git folder the list comes from the agent's own edits, covers the whole session and
  misses what commands wrote.
- After galopin restarts, or with an old galopin, the pane shows everything that differs from the last
  commit and says so.
- Revert needs saving to be allowed (see below). Binary files, files over 256 KiB and protected files
  are listed without content and cannot be reverted. Only the first 200 files are listed.

## Files

The **Files** button opens the workspace's files, from a session or a workspace screen. It is confined
to the workspace: links that leave it are listed, never followed. Only files the computer was set
up to hide (**Hide files**) are hidden: private keys, credential files and `.env` files show. Hiding
keeps files off screens; **the agent can still read them**. A computer with an older galopin that has files turned off shows none:
update galopin on it.

### Search

**Go to file** (**Ctrl+P**, ⌘P on a Mac) finds a file by part of its name. **Search in files**
(**Ctrl+Shift+F**, ⌘⇧F) finds text, with match case, regular expression and a file filter
(`*.ts`, `src/**`). Both skip files git ignores, binary files, hidden files and files over 1 MiB, and
a search stops after 5 seconds with partial results.

The list and the open file refresh by themselves when something changes on the computer. A file you
have edited but not saved asks **Keep mine** or **Load theirs** instead. An older galopin has neither
search nor refresh and asks you to update it.

### Edit and save

**Edit** turns a text file into an editor; **Save** (Ctrl+S, ⌘S) or **Discard**. A save happens only
if the file has not changed since you opened it. If it has, the editor shows **Changed on disk** with
**Reload** (drop your edits) or **Overwrite**. Files over 1 MiB, binary files and images are
read-only, and hidden files are never written.

There is no **Edit** button when the administrator turned saving off, when galopin is too old, or
when an older galopin on the computer has saving turned off (update galopin on it); the pane says
which.

### Tabs, find and replace

Open files stay as tabs; a dot marks unsaved edits, and closing one asks. The editor has find and
replace (Ctrl+F, ⌘F), go to line (Ctrl+G, ⌘G), multiple cursors (Ctrl+click; Ctrl+D), folding and
completion from the words in the file. **Compare** shows your edits against the last save.
**Expand** widens the pane over the chat (Esc brings it back).

### Upload and download

**Upload** and **Upload folder**, or drop files on the list, into the folder you last opened. Any
type, up to **200 MB** per file, at most 5,000 files and 2 GB in one go. If files exist already you
are asked once whether to replace or skip them. Upload needs saving to be allowed.

**Download** takes any file up to **500 MB**. A folder downloads as a zip, up to 20,000 files and
2 GB; links are not followed, hidden files and `.git` are left out, and `SKIPPED.txt` in the zip lists
what was left out. Downloading needs only the explorer. Every save, upload and download is recorded
with its path, not its content.

## Git panel

The branch button opens a small git panel: switch or create a branch, see staged and changed files and
their differences, stage, unstage and **Commit**. It commits as the git user set up on the computer and
runs the repository's git hooks; a failing hook stops the commit and shows its output, and a commit
times out after 2 minutes. It never pushes or pulls. Changing anything needs saving to be allowed. It
needs the workspace folder to be the top of a git repository.

## Terminal

**Terminal** opens a real shell on the computer, starting in the workspace's folder. It needs both the
computer (on once paired; `galopin policy set --no-terminal` turns it off) and your administrator to allow it. Up to 8
terminals per computer by default.

!!! danger "A terminal has no permission checks"

    Anyone who controls your Cerea session can run commands as you on that computer, with no model and
    no approval in between, and can change the computer's own policy. Turn it off with
    `galopin policy set --no-terminal` if that is not acceptable.

On a phone, tap to open the keyboard, swipe to scroll, and long-press to select a word, then drag the
handles and use **Copy** or **Select all**. **Select text** shows the whole buffer as plain text.
To turn it back on, see [Changing the policy later](galopin.md#changing-the-policy-later).

## Images from tools

An image a tool produces (a screenshot, an image the agent read) shows on its card. Only PNG, JPEG,
GIF and WebP are shown, up to 8 per call, each at most 8 MiB and about 50 megapixels. The computer
keeps the bytes; a broken image usually means it no longer has them, for instance after a restart of
an ACP agent.

## Files an agent shows you

An agent can show you what it made: a page, slide deck, report, table, diagram, drawing, component,
source file, image, PDF or Office file. It appears as a card in the conversation and opens beside it,
like the chat's own [artifacts](artifacts.md). Showing a file never needs approval: it changes
nothing, and it can show only what the Files view could open. A path outside the
workspace, a file hidden with **Hide files** and galopin's own files are refused. An older galopin cannot show files.

If an agent only names the file's path, ask it to show you the file or to send it as an artifact.

![A report an agent showed, open beside its session.](assets/screenshots/agent-shown-file.webp){ loading=lazy }

- **Pages** run in a sandbox with no network, no cookies and no access to the app. Files the page names
  by relative path, in its folder and below, are put into it (up to 64 files and 16 MiB), as are
  scripts and styles from the allowed CDNs. The panel lists what it could not load. Module imports
  inside scripts, `fetch` and anything needing a server do not work.
- **Sizes:** text, pages and decks up to 2 MiB; images up to 8 MiB; other files as for download.
- **Copies.** Opening a card keeps a copy in Cerea, so it opens with the computer offline and appears
  in the [Artifacts tab](artifacts.md). Images, PDFs and Office files over 8 or 30 MiB are not copied,
  and each session keeps at most **200 copies and 250 MiB**. Copies go when you delete or archive the
  session, when the computer is removed, and with your account. A `.env` or credential file is copied
  only when it is the file you open, never as part of a page.
- **All of them in one place.** The **Artifacts** button, beside Files and Terminal, lists every file
  the session showed, newest first. Click one to open it, or download it from its row; a file
  no viewer knows, such as an archive, can only be downloaded. In a long
  session, a file shown in a part that is not loaded yet is listed only if it was opened before.
- **Versions.** Showing a changed file again and opening it makes a new version (up to 20 are kept).
  If the file has changed since it was shown, the card says so and the panel shows the current file.
- **Edit and save back.** A Markdown file opens in the document editor and a CSV file in the table
  grid. **Done** writes the file to the computer and keeps a version marked **Your edits**. It needs
  saving to be allowed, the newest copy and an online computer. If the file changed on the computer
  meanwhile, nothing is overwritten. Leaving without **Done** discards your changes. Other file types
  cannot be edited here.
- **Share link…** makes a [share link](artifacts.md) to a kept copy, where your administrator has
  sharing on. It works with the computer offline, and stops when the copy is deleted or coding agents
  are turned off for you. Anyone with the link can see that copy.

## Connectors for an agent

Your agents use one list, under **Resources → Connectors for agents**: your Cerea
[connectors](connectors.md) and the servers of your own computers
([local connectors](local-connectors.md)). **None is on by default.**

- A coding session inherits the list. In the session's **Permissions** (the shield) you can turn one
  off for that session; a session can only narrow the list.
- Cerea runs a Cerea connector with your own sign-in or key, which never reaches the computer. A server
  on the session's own computer is used there; servers on your other computers are not.
- Each call is a **tool** action under the session's [permission step](agent-permissions.md), limited
  to 60 a minute per computer, 80 seconds and 200,000 characters.
- **Apps on my computers may use these connectors too** (on by default) lets apps such as goose Desktop
  or Claude Code in a terminal use the Cerea connectors in the list, under their own approvals. Every
  call is recorded.
- Agents without MCP or tool files (such as pi over ACP) do not get connectors.

![Resources: Connectors for agents, with the servers of a computer and the switch for apps on your computers.](assets/screenshots/workspace-agents-connectors.webp)

## Transcribing and reading documents

An agent can turn a recording into text and read a PDF, scan, Word, Excel, PowerPoint, OpenDocument or
e-book file from the workspace. The computer sends the file straight to your gateway: it is metered to
you and covered by the same privacy rules as a chat attachment, and it works while Cerea is busy.

- Documents up to 30 MB, recordings up to 25 MB, ten calls a minute per session. A long text comes back
  in parts.
- It uses the reader your deployment would use in chat. An Office file only goes to a local reader.
- It is a **tool** action, and the approval card names the file and the reader. A `.env`, `.envrc` or
  credential file is never sent.

## Cost and context

The ring in the message box shows how full the model's context is (or a token count). Its popup has
**This session** and **Latest turn** cost and tokens, as measured by your gateway, your **Quotas** and
**Compact now**. Without a gateway figure and without a figure from the agent, the ring is hidden.

## Fork, retry and roll back

- **Fork from here**, on a finished answer, starts a new session with your prompt and the chat up to that
  point as an attachment, on this or another of your computers, with its own mode and model.
- **Retry** on an answer, or editing a prompt, rolls the session back to before it and sends again.
  `/undo` and `/redo` do the same from the message box. The confirmation says whether files come back.
  With opencode, files come back only in a git repository. With Mistral Vibe, git is not needed: the
  confirmation lists the files to be restored first, and there is no `/redo`. Offered when the agent
  supports it.

## Rename, archive, delete, remove

A session's **⋯** menu, under **Computers**, on its row in the sidebar's list and on the Computers page, has **Schedule this…** ([Schedules](schedules.md)), **Permissions…**,
**Rename**, **Archive** and **Delete**. Archive and Delete both remove the
session, its transcript and its attached files for good; files on the computer are untouched. If the
computer's engine cannot delete sessions, refuses, or does not answer, the panel says so instead. A computer
with an older galopin on an engine other than opencode cannot confirm a delete: the panel says the session may
come back, and updating galopin there fixes it.

To remove a workspace, use **Archive** in its **⋯** menu, under **Computers** or on the Computers page. Its
sessions are archived with it; files on the computer are untouched, unless you choose to remove a git
worktree's folder too.

A chat **owns** the sessions it started, and the ones those sessions started on the same computer.
You can still open and steer them; writing in one does not change that.

- **Deleting** the chat (also several chats, a project with its chats, or all chats) lists those
  sessions and deletes them with it: gone for good, with their transcripts; files on the computer
  stay. Tick **Keep these sessions** to keep them as sessions of their own. A computer that is
  offline has its sessions deleted when it is back; until then they are hidden. A session is deleted
  also when another chat sent it a message; the confirmation says so. A delete that fails is tried
  again; after 24 hours of failures with the computer online, or at once if its engine cannot delete,
  the session is left there and shows again. On goose, a session that went on working after the delete
  was asked and before the computer was back may be kept and shown again. If the confirmation could not check for sessions,
  **Keep these sessions** starts ticked.
- **Archiving** the chat hides its sessions in Cerea; unarchiving, or sending a message in it, shows
  them again. A session that is working or needs you stays visible until it is done. Nothing changes on
  the computer.
- **Keep as its own session**, in the session's menu, takes it out of its chat for good.
- On goose and Mistral Vibe, once galopin restarts, sessions that a session started are no longer
  known as such: they stay when the chat is deleted.

Deleting a chat from an older app keeps its sessions.

After **Remove computer** the computer is refused; to pair it again, run `enroll` again, or, for the
Cerea desktop app, connect it again in the app. Either makes a new computer. Cerea also asks where you sign in to end that computer's sign-in, also when it is off.
Whether and when that ends it depends on that provider (one without a revocation endpoint is not asked),
so if the computer is lost, end the sign-in there too. Where you may use local connectors, **Stop using for agents**
instead keeps it for its [connectors](local-connectors.md#stop-using-a-computer-for-agents) only, and
can be turned back. A computer marked **access revoked** (a disabled account or sessions ended
since it enrolled) stays listed with the command to enroll again until you remove it.

A computer that lost the coding-agent right, or a required group, is not revoked: it stays paired and
reconnects when the right returns. Without the right, **Computers** disappears and the page says
it is not available for your account.

## If something goes wrong

| What you see                               | What to do                                                          |
| ------------------------------------------ | ------------------------------------------------------------------- |
| No **Computers** in the sidebar            | Not turned on here, or not for your account: ask your administrator |
| Computer **offline**                       | Start galopin there, see [galopin](galopin.md)                      |
| "This computer's enrollment expired"       | Run `galopin auth login` there. If it was revoked, `enroll` again   |
| The banner about an earlier Deny or policy | Start a new session                                                 |
| A command is refused                       | See [Slash commands](#slash-commands)                               |
| "Lost the live connection"                 | Reload; the computer may be offline                                 |
