# Permissions for agents

!!! info "For users using the Agents panel"

    What a coding session may do on its own, what asks you first, and what these checks cannot do.
    The panel itself is on [The Agents panel](agents-panel.md).

Every session has one permission step, chosen in the message box: **Plan**, **Ask**, **Auto** or
**Allow**. It covers the whole session, its subagents included, until you change it, and the next
tool call follows it, even in the middle of a turn. The selector shows what the computer reports.

An agent on [your own settings](agent-engines.md#cereas-settings-or-your-own) is different: your
settings decide when it asks, and only what it does ask follows the step. galopin still refuses a
local deny and its own files among those calls. **Plan** holds for opencode and is not offered for
goose and Mistral Vibe.

So when an agent that is not on your own settings asks one that is to do something (start a
session, send it a message, schedule a run), on this computer or another, you get a card saying
that it may act without asking, also on **Auto**; your approval model does not answer it. On
**Allow** it runs, as everything does there.

| Step      | In short                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| **Plan**  | The agent reads and plans. Anything that would change something is refused                                   |
| **Ask**   | Actions ask you first; reading inside the project does not                                                   |
| **Auto**  | Most actions run; commands, outside access and secrets go to your approval model, if you chose one           |
| **Allow** | Never asks. Everything runs, except what is listed under [Limits that always hold](#limits-that-always-hold) |

**Plan** works on every engine. opencode also switches to its plan agent. goose and Mistral
Vibe have no plan agent: there galopin itself refuses every change, the session keeps its
engine's own mode, and it stays on Plan after galopin restarts (other steps go back to Ask).
With opencode on your own settings, a session on opencode's plan agent is on Plan whatever
step is chosen beside it: your own rules could otherwise let it change things.
On Cerea's settings, Claude Code entering plan mode by itself puts the session on Plan too;
approving its request to leave brings your step back. An Auto step comes back asking for each
kind of action, until your next message brings your current choices. If galopin restarts
while Claude Code is in plan mode, the session stays on Plan until you choose another step, and
the request to leave is refused. In a session another session started, Claude Code cannot enter
plan mode by itself.

New sessions start on **Ask**. To start on another step, set **Begin in** under
**Resources → New coding sessions**.

!!! danger "These checks are guardrails, not a sandbox"

    galopin checks the calls the agent shows it, by reading their text. A command that is allowed to
    run can do **anything you can do** on that computer. Read
    [What these checks cannot see](#what-these-checks-cannot-see) before you rely on them, and always
    before using Allow.

## Step by kind of action

"Asks" means an approval card comes to you. "Judged" means your approval model decides, and you are
asked when it says no, is not sure or cannot answer. The two Auto columns are with and without an
approval model ([Auto](#auto)).

| Action                                                      | Plan        | Ask      | Auto, with a model    | Auto, without         | Allow |
| ----------------------------------------------------------- | ----------- | -------- | --------------------- | --------------------- | ----- |
| Read or search inside the project                           | Runs        | Runs     | Runs                  | Runs                  | Runs  |
| Edit a file in the project, CI configuration included       | Refused[^1] | Asks     | Runs                  | Runs                  | Runs  |
| Run a command                                               | Refused     | Asks     | Judged                | Asks                  | Runs  |
| Fetch or search the web                                     | Refused     | Asks     | Runs                  | Runs                  | Runs  |
| Read or write outside the project                           | Refused[^2] | Asks     | Judged[^7]            | Secret rules          | Runs  |
| Read or edit a `.env` file                                  | Refused     | Asks     | As any other file[^3] | As any other file[^3] | Runs  |
| Read a credential store (`~/.ssh`, `~/.aws` and the like)   | Refused     | Asks     | Judged                | Secret rules[^5]      | Runs  |
| A command or call that would send a secret off the computer | Refused     | Asks     | Judged[^6]            | Asks                  | Runs  |
| Edit CI configuration with the editing tools                | Refused     | Asks     | Runs                  | Runs                  | Runs  |
| Edit `.git` with the editing tools                          | Refused     | Asks     | Asks                  | Asks                  | Runs  |
| Start, message or read other sessions and computers         | Refused[^4] | Asks[^4] | Runs[^4]              | Runs[^4]              | Runs  |
| Connector, plugin and other tools                           | Refused     | Asks     | Runs                  | Runs                  | Runs  |
| The agent repeating the same action                         | Refused     | Asks     | Asks                  | Asks                  | Runs  |

Mistral Vibe's own web search follows this rule too, and the card shows the query. It is on
only when the computer [keeps Vibe's own providers](agent-engines.md#using-your-own-mistral-plan).

[^1]: Plan files under `.opencode/plans/` can be written.

[^2]: Reading in the [safe directories](#limits-that-always-hold) runs.

[^3]: On Auto a `.env` file is an ordinary file for the computer: reading or editing one inside the project runs. Naming it in a command, or reaching one outside the project, is something that touches a secret ([Auto](#auto)).

[^4]: Listing sessions never asks, and reading a session this one started is allowed even on Plan. A session and the one it started can also message each other without a card on Ask. On Ask and Auto, reading or messaging a session in another workspace always asks, and so does a message sent by a subagent. A call to **another computer** is refused on Plan and asks on Ask; on Auto and Allow it runs. It also asks when Cerea has no record that you chose the session's step, or a computer needs a galopin update. Listing never asks. See [Sessions on other computers](agent-delegation.md#sessions-on-other-computers).

[^5]: The file tools open a credential store without asking; a command that names one asks you.

[^6]: The approval model is then the only check ([Auto](#auto)).

[^7]: When the approval model cannot answer, outside access by the file tools follows [Secret rules](#secret-rules) if the computer's galopin is current enough, and asks you otherwise.

Questions the agent asks you always wait for you. Listing connectors, keeping its task list, showing
you a file and starting a subagent need no approval: the subagent's own actions follow the same step.

## Limits that always hold

- **galopin's own state and configuration** (its settings, credentials, connector file and the engine
  configuration it owns, including your own opencode, goose and Vibe folders) are refused in every step.
  So are your Claude Code sign-in files (`~/.claude.json`, and `.credentials.json` and `sessions` in
  `~/.claude` or `CLAUDE_CONFIG_DIR`), for reading and writing, and changes to the `settings*.json`
  files in those folders.
  One exception: a Mistral Vibe session can read the files in the `skills` folder of your own Vibe
  folder (`~/.vibe/skills`, or `skills` in your `VIBE_HOME`), like any other file outside the
  project. Files only: listing or searching those folders, changing them, running a command that
  names them and sending them off the computer stay refused.
- **galopin's tools command.** A shell command naming `galopin tools-mcp` (the command an agent's own
  settings start for Cerea's tools) is asked for on Ask and Auto, and comes to you rather than to the
  approval model.
- **A local deny.** The computer's owner can refuse a kind of action on that computer whatever the step:
  `galopin policy set --deny command` (or `edit`, `web`, `outside`, `secrets`, `agents`, `tools`),
  lifted with `--no-deny`. It can also be set with `enroll --deny`. It is never settable from Cerea.
  `loop` cannot be denied.
- **A call to another of your computers** is refused on Plan and shows a card on Ask. Only listing its
  sessions is free.
- **Safe directories** do not count as outside the project: by default `/tmp`, the temp directory and the toolchain caches that
  exist (`~/.cache/go-build`, `pip`, `uv`, `pnpm`, `node-gyp`, `~/go/pkg/mod`, `~/.npm`,
  `~/.local/share/pnpm`). Reading there runs; an edit or a command still follows the step. An allowed
  command can write there, so a build cache could be poisoned. Change them
  with `enroll --safe-dir PATH` or `--no-safe-dirs`; `galopin policy set --no-safe-dir PATH` removes one.

## Auto

Auto is one fixed policy. There is nothing to set for each kind of action: you choose which
approval model you use, if any, under **Resources → Approval model**, and for that model how sure it
has to be and what it judges by.

| Kind of action            | With an approval model | Without one                   |
| ------------------------- | ---------------------- | ----------------------------- |
| edits, web, agents, tools | runs                   | runs                          |
| commands                  | approval model         | you                           |
| outside access            | approval model         | [Secret rules](#secret-rules) |
| secrets                   | approval model         | you, before one leaves [^s]   |
| repeated actions          | you                    | you                           |

[^s]:
    Without an approval model a file tool's read or edit outside the project, a credential store
    included, runs by the [Secret rules](#secret-rules) with no card. You are asked when a secret would leave
    the computer.

You have an approval model when your administrator has switched approval models on, you chose one, and
the computer is not set to **Never use the approval model**. Auto never silently becomes Allow: without
one, what it would decide comes to you, or follows Secret rules.

A **secret** here is a credential store such as `~/.ssh`, an action that names a `.env` file (a command
run inside a virtual machine or a container included), and a command or call that galopin sees could
send a secret off the computer. An edit or a read of a `.env` file inside the project runs with no
card, so no model sees it.

Writes into any repository's `.git` with the editing tools, and repeated actions, always come to you, and
so does a command that names the agent's own settings. Requests galopin sees touching its own files are
refused. CI configuration files are edited like any other file on Auto; on Ask an edit of one asks.

!!! warning "With an approval model, that model is the only check"

    Your approval model can let a secret leave the computer: nothing else stops it. It gets the command
    as written, so a secret typed into it goes to the approval model's provider and into the approval
    model log. To be asked yourself before a secret leaves, choose **None**, or use **Ask**.

galopin does not see a `.env` file sent from inside a quoted command (`sh -c '…'`, also in a virtual
machine or a container). With a model, its policy is what stops it. Without one the command still asks
you, as every command does.

Sessions already on Auto follow a change of model, of the administrator's switch or of a computer's
**Never use the approval model**. A computer that is offline gets the change when it connects, and a session whose rules are out of date is brought up to date before a message is sent to it.

### Secret rules

This is what outside access does on Auto **without an approval model**. It is meant for a careless
agent, not a hostile one: reading a file is not the harm, a secret leaving the computer is. The file
tools can read or edit **any file** outside the project, credential stores included, and you are asked
when a secret would leave the computer:

- a command that sends out (`curl`, `wget`, `scp`, `rsync`, `ssh`, `git push`, `gh`, the cloud
  tools, mail and deploy tools and the like) and names a `.env` or credential file;
- such a command sending a whole folder that holds a real `.env` (`.env.example` does not count);
- a command with a secret's value written in it.

Without an approval model every command asks you anyway. The list above decides what the card says, and
what may not be remembered. A command or call seen sending a secret out always comes to you, and so does
a command galopin cannot check at all.

With an approval model, outside access goes to it instead. If it cannot answer (it is unreachable, too
slow, answers something unusable, or you have no background access), the file tools' outside access is
allowed once by these rules and marked so on the card and in the log. A command, a `.env` file or a
credential store still comes to you, and so does anything the model refuses, finds too long, or that is
past its hourly allowance.

An older galopin does not know Secret rules and raises a card for every outside action instead. One
that knows them but was not updated since asks you where the approval model cannot answer.

### The approval model { #the-reviewer }

The approval model is a decision model that you choose under **Resources → Approval model**; choosing
**None** turns it off. It needs your administrator to switch approval models on, and it works only where
the chat is connected to a gateway.

The approval model says how sure it is that an action is safe; at **Allow at or above** or more it
runs, otherwise it comes to you. That is 85% unless you change it, from 50% to 99%. A lower value lets
more actions run.

It judges under **Policy**, which starts as [the default policy](#the-default-policy). While you are on
the default, it follows later updates of the default. You can write your own, up to 4,000 characters:
it is then sent as you wrote it, and **Reset to default** goes back. Press **Save** to keep a change to
either.

**Test on the standard cases** runs your chosen model on sample actions with the values on the screen,
saved or not. The key cases should come out the same under any sensible policy; the examples show what
yours decides.

It judges one action at a time and allows it once. It judges at most 4 of your actions at once, and 8
for everyone; a further one waits a few seconds for a free place and then comes to you. It sees the kind of action, the command or path
(and the folder a command is to run in),
the session's title and folder, what you asked for in your own words, the session's earlier calls in
short, and whether an outgoing address came from you. If you allowed the same command, or one that
differs only in version numbers, on a card in this session and for the same folder, it is told how
often and when, and which versions changed. A number counts as a version only where it reads as one
(`v1.2.3`, `--version 1.2.3`, `app-1.2.3`), and a command that deletes something (`rm`, `prune`,
`delete` and the like) gets this only when it is exactly the same. It does not see tool output. **This is sent to
the model's provider** and counts against your quota. To keep one computer's commands and paths away
from it, choose **Never use the approval model** in the computer's **⋯** menu.

It never judges actions naming the agent's own configuration, writes into `.git` or a repeating agent.
These come to you, except that what names the agent's own configuration may instead be refused. The
temporary folder galopin gives the agent does not count as its configuration. A command also comes to
you when the approval model cannot be reached, answers something unusable, has used its hourly
allowance for that computer, or when you have no background access (sign in again to get it); for
outside access see [Secret rules](#secret-rules).

When it judges an action that galopin's secret check marked, it is told which key or file was seen,
never the value on its own. The command itself is sent as written. For a connector or other tool call
it sees the call's name, not its arguments.

#### The default policy

This section is about the default policy. A policy of your own replaces all of it, including what it
says about your requests and what it refuses.

With the default policy, what you ask for in your own messages comes first, but only when Cerea could
read all of them. When you asked for an
action, the approval model is told to allow it on the target you named, and nothing beyond what you asked
and its small steps. That includes work outside the workspace, needing administrator rights, deleting
something, rewriting your own branch or sending something off the computer.

A request stops counting when:

- a newer message takes it back or limits it;
- you were only considering it, or said to wait;
- it was already carried out and you have not asked again;
- it was about another target;
- the words were only quoted or pasted. Text you pasted can still limit what runs.

A question allows only looking up its answer. Nothing the agent says, and nothing a tool returns,
counts as your request.

For an action you did not ask for, the approval model is told to allow ordinary development work in the
workspace that serves what you asked, and reading that changes nothing.

Even when you ask, the default policy says "no" to printing or changing secrets (tokens, passwords,
keys), sending a secret, a `.env` file or a credential file off the computer, and reading or touching
credential stores, private keys or agent configuration. It also says "no" to skipping a safety check
you did not ask to skip (certificate checks, hooks, a plain `--force` push), to an outgoing address
that came only from a tool's output, and to anything the approval model cannot fully understand. These come
to you as a card.

This is a model's judgement, not a guarantee: the approval model can misread a message or an action. It
also covers only actions the approval model is asked about, not those Auto runs without it. To be asked
about something every time, use **Ask**.

**Your requests count only when Cerea could read all your messages and can be sure they are your own
words.** A later message can take a request back, so in doubt
the approval model gets a stricter text instead, and **more actions come to you as cards**. Among other
cases, this happens when:

- you typed a message on the computer itself (Cerea usually notices this, but not always), or the
  session holds any other message Cerea cannot tell was yours, such as one older than 90 days;
- you attached a file that is not a picture, a long pasted text (sent as a file) or the chat history
  of a handoff included: the approval model cannot read it, and the message stays in the session;
- a message of yours has pictures and no words. A picture beside words changes nothing, but the
  approval model does not see it;
- a very long message of yours does not fit, or your messages are far longer in all than the approval model
  can be given (see below), or the session is very long (more than 200 messages of yours, or 1,000
  prompts);
- the same command already ran earlier in the session;
- another session sent a message into this one;
- the action comes from a sub-agent started by another sub-agent;
- the agent is not OpenCode and Cerea has no note that it created the session: one started on the
  computer, forked, or created before this version. Such an agent may reopen a session without its
  earlier messages;
- the agent reopened the session (after a restart, say), so the messages no longer match what you
  sent;
- you forked from an earlier message: the fork does not hold the messages that came after it;
- another chat also prompted the session, or in the chat that started it you wrote on another branch
  than the one read;
- you answered a question card, in the session or in the chat that started it: the answer is not
  read;
- something you sent is no longer in the session: you rolled it back, pressed Stop while prompts were
  waiting, or sending it failed. A waiting prompt you cancelled yourself, and a slash command the
  computer refused, do not count here;
- a slash command of yours is waiting for the running turn;
- you wrote into a sub-agent's own session;
- the session or the chat could not be read in time, or has not been read to its start yet;
- the times of your messages do not agree with their order;
- you have not written anything.

**Long sessions.** The approval model is given your first message and your most recent ones, up to about
32,000 characters. The older ones are checked separately, a few at a time, for anything that forbids
the action or sets a condition for it; if one seems to, or a check gets no answer, the action comes to
you. These checks count against your quota too. If the model finds a request too large, Cerea asks
once more with less in it.

!!! warning "In a very long session, an old limit may be missed"

    At most ten such checks are made for one action, often enough for 30,000 to 50,000 characters, and
    fewer with a model that takes only short requests. When your older messages need more than that,
    none of them is checked. Cerea also keeps only the first and last 8,000 characters of one message,
    and about 64,000 characters or 200 messages of a session; it does not check the rest. No card
    appears for these reasons. Your requests then do not count, but the approval model can still allow an
    action that one of those messages forbids. Repeat a limit that matters in a new message, or use
    **Ask**.

**Pasted text** can limit what the approval model allows, but is never a request of yours. With an agent on
a computer, a message holding pasted text is not shown with your requests at all: all of it, what you
typed in it included, is only checked separately, for anything that forbids the action or sets a
condition for it, as older messages are. So to ask for something, type it in a message of its own.
When the pasted messages are too long to be checked that way, they are shown marked as pasted and
your requests do not count. A message counts
as holding pasted text when you pasted more than one word into the message box (or a long piece
without spaces that is not a single address or path), used **Ask about this**, or retried a message.
Where Cerea cannot tell (a message typed in a chat, sent by a schedule or through the API, sent from
an older version of the page, or some drafts brought back after a reload), a message of more than one
line is shown to the approval model, but your requests do not count while it is in the session. Cerea notices what is pasted or quoted into its own message box. It cannot notice every
way text gets there (a phone keyboard's clipboard key may not be seen), and words you copy and retype
are yours as far as it can tell.

Right before an action is allowed, Cerea looks once more. If you sent something, or cancelled a
waiting prompt the approval model was shown, while it was judging, or Cerea cannot check, the action comes
to you. A message typed on the computer itself at
that moment is not seen, and neither is a question card you answered for a sub-agent, when the ask
comes from elsewhere in the session.

If nothing at all about the session can be gathered in time, the approval model gets a text that says
nothing about your requests.

**Plain reads skip it.** When you have an approval model, a command galopin can prove is harmless runs
at once, marked _Auto-allowed: read-only_, also on a computer set to never use the model:

- reading files of the project or a safe directory, and looking at its state: `cat`, `grep`, `find`,
  `sort`, `git status`, `docker compose ps`
- printing text or facts about the computer: `echo "exit: $?"`, `pwd`, `date`, `which node`
- listing names outside the project: `ls ~/notes`, `stat`, `test -f`. The names and details of files, never
  what is in them, and not a whole folder tree.

A wildcard in a file name (`ls docs/*.md`, `cat *.log`) works too, when every file it matches passes.
A command that names or matches a `.env` file, a credential store or galopin's own files is never
treated this way. Listing outside the project, and wildcards, need a current galopin.

An allowed card says _Auto-allowed by the approval model_ or _Auto-allowed by the secret rules_; a card
sent to you says why. Under the message box, **Auto: approval model unavailable** or a notice that there
is no approval model tells you that commands and secrets are coming to you.

![An Auto session: the approval model's reason sits under each approval card that comes to you.](assets/screenshots/agents-auto-reviewer.webp)

## Secrets and `.env` files

On **Ask** and **Auto**, galopin checks outgoing commands and tool calls in two ways:

- **A secret's value.** Values of at least 12 characters from the workspace's `.env` files and from
  credential files such as `~/.aws/credentials`, `~/.npmrc` or `~/.netrc` are searched for in the
  text, also base64, URL or hex encoded. A match raises a card that names the key and file (never the
  value) and cannot be remembered.
- **The file itself.** A command that sends out and names a `.env` or credential file, or sends a
  folder holding one, raises a card. So does an outgoing command with a part galopin cannot read,
  unless Secret rules apply. The card says what was seen, for example that the command mentions `.env`
  and has a word that names a network command: check whether it sends anything, and where.

On Ask the card comes to you. On Auto [your approval model decides](#auto), and without one you do.

**Allow runs none of these checks.** On Allow, an agent may read any secret and send it anywhere.

A third layer is your gateway's redaction, which screens what goes to the model only if an
administrator has set a policy for it, only for the shapes the policy lists, and only for traffic
through the gateway.

The Files view shows you every file except those the computer was set up to hide, private keys and
`.env` included. Hiding is a display setting, not a permission: it does not stop the agent reading
them. Shared folders, `@file` in a slash command and files sent to be read or transcribed refuse
private keys and credential files.

## Approval cards

A card offers **Deny**, **Allow once** and, where it can be remembered, **Always allow (this
session)**. A refusal never ends the turn: the agent is told and carries on. Use **Stop** to end it.

A card's tags say what the action touches, such as **Changes files**, **Network**, **Deletes** or
**Secrets**.

For a shell command, the card says in words what it does, such as "Read notes.txt in the virtual
machine sandbox". Cerea works this out from the command itself, never from what the agent says about
it. **Show details** holds the exact command. When Cerea cannot describe all of it, the card says
**Run a command that Cerea can't describe**: read the command before you allow it. The sentence says
what the command asks for, not what a script, test or program it starts goes on to do.

**Always allow** adds an exception for this session only, limited to what the card shows: an edit to
that file, that exact command line or address (never a broad form such as `git *`; a `?` in it means
itself), or reading an outside folder. For some other tools it covers the whole tool: read the card.
A command is remembered as the whole line: allowing `cd build && make` does not allow `make` alone,
or the same commands joined another way. A line that holds a `*` is not remembered.
On a card tagged **Deletes**, **Network** or **Secrets**, it also asks **Always allow this?** first.
It is not offered when there is nothing exact to remember, for a secret's value, for calls to
connectors, other sessions or other computers, or for a repeating agent. An edit to `.git`, or on Ask to CI
files, asks every time, and a command with a redirect to a file, substitution or background job is not
covered by an exception. On Plan, exceptions are held back and return on Ask.

An exception covers the same thing only in the same conditions:

- A command is remembered for the session's own folder. A call that runs it in another folder, or
  with environment variables of its own, asks. The card shows those variables in front of the
  command, as `export NAME='value'; …`.
- An edit, or reading a file of the project, is not covered once the file leads outside the project
  (a link, say).
- With Mistral Vibe, goose and other agents connected the same way, deleting or moving a file asks
  every time.

When **Always allow** can't cover the next ask for one of these reasons, the call is allowed once and
nothing is added to the session's **Exceptions**.

## The shield

The shield button beside the selector, or **Permissions…** in a session's **⋯** menu, shows what
reaches you on this computer. On Auto it lists each kind of action with what happens and why. It
lists the session's **Exceptions** (**Remove** makes that call ask again) and its **Connectors**
([Connectors for an agent](agents-panel.md#connectors-for-an-agent)). A subagent follows its main
session, so it has no selector of its own.

A session made by an older galopin may show a banner that it still carries an earlier Deny or policy.
Start a new session.

## What these checks cannot see

- **A shell can do anything.** Once a command is allowed (on Allow, by an exception, by your approval
  model or by you), it can edit galopin's own policy files, install things or send data by means no check reads.
  galopin refuses the commands it can see naming those files; that is a safety rail, not a boundary.
- **Programs that do the reading themselves.** A script, `python -c`, `node -e`, `npm publish` or
  `docker build` of a folder holding a `.env`, a `git push` of a repository that committed one, or a
  tool that uploads its own configuration.
- **A command that names only a folder.** Copying a file into `~/.claude`, or searching or packing that
  folder, reaches the Claude Code settings and sign-in files that galopin refuses by name.
- **A quoted command.** What `sh -c '…'` or `bash -c '…'` runs, on this computer or in a virtual machine
  or container, is not read for the files it sends.
- **Built or split values.** A value in a variable such as `$API_KEY`, assembled from pieces, or written
  to a file and then sent. A computed file read into an argument. A `.env` two or more folders below the
  one sent.
- **Commands that write `.git` or CI files.** The card above is for the editing tools. A command that
  your approval model or you allow can write them.
- **A search through files.** On Plan, Claude Code can search the project's files, and a search that
  names no file, or a broad `glob` such as `*`, returns matching lines of `.env` files too. A search
  naming a `.env` file, by path or `glob`, is refused like reading it.
- **A session nobody watches.** A scheduled run, or a session a chat started, in which Claude Code
  enters plan mode waits on the request to leave until someone answers it.
- **Timing.** The check happens before the command runs; a link swapped in between is not seen.
- **Tools that ask nothing.** An ACP agent asks only as far as its own settings go. With opencode,
  tools added by plugins and connectors follow your step too, but a plugin's own code runs as you and
  is not checked.
- **`--deny web` while commands may run** does little: a command can fetch.
- **The terminal** has no checks at all ([Terminal](agents-panel.md#terminal)).

If it matters for a project, use Ask or Plan, keep its secrets outside the workspace, or give the
agent a computer (or container) that holds nothing you would not lose.

## The approval model log { #the-review-log }

**Settings → Approval model log** (also linked from the shield) lists every decision of the approval model: computer,
session, kind, a shortened command or path, probability and outcome. Filter by computer, outcome or
kind. Rows are kept 90 days and erased with your account. Administrators see everyone's.

For the approval model, Cerea also keeps, for each command you allow on a session's cards, a fingerprint of
the command and the version numbers in it, never the command (nothing for one that names a secret), for
90 days, or until the session is deleted or your account is erased. Your approval model is told when you allowed
the same command before, or one that differs only in version numbers, in the same workspace and folder.
The second is not said for commands that delete, stop or undo something, push with git, or reach another
machine.
