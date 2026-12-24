# Permissions for agents

!!! info "For users using the Agents panel"

    What a coding session may do on its own, what asks you first, and what these checks cannot do.
    The panel itself is on [The Agents panel](agents-panel.md).

Every session has one permission step, chosen in the message box: **Plan**, **Ask**, **Auto** or
**Allow**. It covers the whole session, its subagents included, until you change it, and the next
tool call follows it, even in the middle of a turn. The selector shows what the computer reports.

| Step      | In short                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| **Plan**  | The agent reads and plans. Anything that would change something is refused                                   |
| **Ask**   | Actions ask you first; reading inside the project does not                                                   |
| **Auto**  | Each kind of action runs, is judged by your reviewer model or comes to you, as you set                       |
| **Allow** | Never asks. Everything runs, except what is listed under [Limits that always hold](#limits-that-always-hold) |

New sessions start on **Ask**. To start on another step, set **Begin in** under
**Resources → Agents → New coding sessions**.

!!! danger "These checks are guardrails, not a sandbox"

    galopin checks the calls the agent shows it, by reading their text. A command that is allowed to
    run can do **anything you can do** on that computer. Read
    [What these checks cannot see](#what-these-checks-cannot-see) before you rely on them, and always
    before using Allow.

## Step by kind of action

"Asks" means an approval card comes to you. "Row" means your setting for that kind of action
([Auto](#auto)).

| Action                                                      | Plan        | Ask      | Auto                  | Allow |
| ----------------------------------------------------------- | ----------- | -------- | --------------------- | ----- |
| Read or search inside the project                           | Runs        | Runs     | Runs                  | Runs  |
| Edit a file in the project                                  | Refused[^1] | Asks     | Row                   | Runs  |
| Run a command                                               | Refused     | Asks     | Row                   | Runs  |
| Fetch or search the web                                     | Refused     | Asks     | Row                   | Runs  |
| Read or write outside the project                           | Refused[^2] | Asks     | Row                   | Runs  |
| Read or edit a `.env` file                                  | Refused     | Asks     | As any other file[^3] | Runs  |
| Read a credential store (`~/.ssh`, `~/.aws` and the like)   | Refused     | Asks     | Row[^5]               | Runs  |
| A command or call that would send a secret off the computer | Refused     | Asks     | Row[^6]               | Runs  |
| Edit `.git` or CI configuration with the editing tools      | Refused     | Asks     | Asks                  | Runs  |
| Start, message or read other sessions                       | Refused[^4] | Asks[^4] | Row                   | Runs  |
| Connector, plugin and other tools                           | Refused     | Asks     | Row                   | Runs  |
| The agent repeating the same action                         | Refused     | Asks     | Asks                  | Runs  |

[^1]: Plan files under `.opencode/plans/` can be written.

[^2]: Reading in the [safe directories](#limits-that-always-hold) runs.

[^3]: On Auto a `.env` file is an ordinary file. Reading one inside the project runs; editing it, naming it in a command or reaching one outside the project follows that row. Where the row is **Reviewer** or **You**, the **secrets** row decides too ([Auto](#auto)).

[^4]: Listing sessions never asks, and reading a session this one started is allowed even on Plan. A session and the one it started can also message each other without a card on Ask. On Ask and Auto, reading or messaging a session in another workspace asks even where the row runs, and so does a message sent by a subagent. A call to **another computer** asks on Ask, Auto and Allow, except listing.

[^5]: The **secrets** row decides, and the action's own row on **You** keeps it with you ([Auto](#auto)). With outside access on **Secret rules**, the file tools open a credential store without asking.

[^6]: With outside access on **Secret rules** it always comes to you. Otherwise the **secrets** row and the action's own row decide, and with **Reviewer** your reviewer model is the only check.

Questions the agent asks you always wait for you. Listing connectors, keeping its task list, showing
you a file and starting a subagent need no approval: the subagent's own actions follow the same step.

## Limits that always hold

- **galopin's own state and configuration** (its settings, credentials, connector file and the engine
  configuration it owns, including your own opencode, goose and Vibe folders) are refused in every step.
- **A local deny.** The computer's owner can refuse a kind of action on that computer whatever the step:
  `galopin policy set --deny command` (or `edit`, `web`, `outside`, `secrets`, `agents`, `tools`),
  lifted with `--no-deny`. It can also be set with `enroll --deny`. It is never settable from Cerea.
  `loop` cannot be denied.
- **A call to another of your computers** shows a card on Ask, Auto and Allow, and is refused on Plan.
  Only listing its sessions is free.
- **Safe directories** do not count as outside the project: by default `/tmp`, the temp directory and the toolchain caches that
  exist (`~/.cache/go-build`, `pip`, `uv`, `pnpm`, `node-gyp`, `~/go/pkg/mod`, `~/.npm`,
  `~/.local/share/pnpm`). Reading there runs; an edit or a command still follows its own row. An allowed
  command can write there, so a build cache could be poisoned. Change them
  with `enroll --safe-dir PATH` or `--no-safe-dirs`; `galopin policy set --no-safe-dir PATH` removes one.

## Auto

On Auto, each kind of action has a row, under **Resources → Agents → On Auto, per kind of action**.

| Kind of action            | Starts as        | Choices                           |
| ------------------------- | ---------------- | --------------------------------- |
| edits, web, agents, tools | **Runs**         | Runs, Reviewer, You               |
| commands                  | **Reviewer**     | Runs, Reviewer, You               |
| outside access            | **Secret rules** | Runs, Secret rules, Reviewer, You |
| secrets                   | **You**          | Reviewer, You                     |
| repeated actions          | **You**          | fixed                             |

**Runs** runs with no card. **Reviewer** asks your reviewer model, and you when it is not sure or not
available. **You** asks you. Auto never silently becomes Allow: without a reviewer, everything set to
Reviewer comes to you.

The **secrets** row also decides what touches a secret: opening a credential store such as `~/.ssh`,
an action that names a `.env` file (a command run inside a virtual machine or a container included),
and a command or call that galopin sees could send a secret off the computer. The reviewer judges one
only when neither that row nor the action's own row is on **You**; for a command, the commands row
must not be on **You** either. The action's own row is the one it would have without the secret: a file
outside the project counts for outside access, and so does a file given with its full path. As the
secrets row starts on **You**, these come to you until you set it to **Reviewer**. An action that only
names a `.env` file, and whose own row lets it run, shows no card, so the secrets row does not stop it.

!!! warning "With Reviewer, the reviewer model is the only check"

    With these rows on **Reviewer**, your reviewer can let a secret leave the computer: nothing else
    stops it. It gets the command as written, so a secret typed into it goes to the reviewer's model
    provider and into the review log. To be asked yourself before a secret leaves, keep outside access
    on **Secret rules** (where it starts) or the secrets row on **You**.

galopin does not see a `.env` file sent from inside a quoted command (`sh -c '…'`, also in a virtual
machine or a container). There your rows decide, on Secret rules too: on **Reviewer** the reviewer's
policy is what stops it, and a commands row on **Runs** shows no card at all.

### Secret rules

This choice is for the outside-access row, and it is meant for a careless agent, not a hostile one:
reading a file is not the harm, a secret leaving the computer is. With it, the file tools can read or edit **any
file** outside the project, credential stores included, and you are asked when a secret would leave the
computer:

- a command that sends out (`curl`, `wget`, `scp`, `rsync`, `ssh`, `git push`, `gh`, the cloud
  tools, mail and deploy tools and the like) and names a `.env` or credential file;
- such a command sending a whole folder that holds a real `.env` (`.env.example` does not count);
- a command with a secret's value written in it.

A variable or `$(…)` in a command counts only where it could be a file being sent, so
`git push origin $BRANCH` is no reason to ask, and neither is a key used to log in (`ssh -i`,
`--kubeconfig`, `KUBECONFIG=` and similar). Commands and edits inside the project still follow their own
rows: `cat ~/.ssh/config` in a shell is a command. It runs where the commands row is on **Runs**;
otherwise the **secrets** row has a say too.

With Secret rules, a command or call seen sending a secret out always comes to you, whatever the
secrets row says, and so does a command galopin cannot check at all. With **Reviewer**, **You** or **Runs** on this row, credential stores and outgoing
commands with a part galopin cannot read raise a card for the secrets row. The checks in
[Secrets and `.env` files](#secrets-and-env-files) apply whatever the row says. An older galopin does
not know Secret rules and raises a card for every outside action instead. One that knows them but was
not updated since sends you every command that opens a credential store while outside access is on
**Secret rules**.

### The reviewer

The reviewer is a decision model that you choose under **Resources → Agents → Reviewer**. It needs
your administrator to switch reviewers on, and it works only where the chat is connected to a
gateway. To use it:

1. Turn on **Use a reviewer for Auto** and choose a **Decision model**.
2. Set **Allow at or above** (0.50 to 0.99, 0.85 to start). The reviewer says how sure it is that an
   action is safe; at or above this it runs, otherwise it comes to you.
3. Edit the **Reviewer policy** if you want: what counts as routine on your computer, up to 4,000
   characters. **Reset to default** returns to [the default](#the-default-policy), which follows later
   updates.
4. **Test on the standard cases** runs your reviewer on sample actions. Key cases should pass under any
   sensible policy; the examples show what yours decides. It never stops you saving.

It reviews one action at a time and allows it once. It sees the kind of action, the command or path,
the session's title and folder, what you asked for in your own words, the session's earlier calls in
short, and whether an outgoing address came from you. It does not see tool output. **This is sent to
the model's provider** and counts against your quota. To keep one computer's commands and paths away
from it, choose **Never auto review requests** in the computer's **⋯** menu.

It never judges actions naming the agent's own configuration, edits to CI configuration or `.git`, a
repeating agent, calls to your other computers, or, with outside access on Secret rules, anything
seen sending a secret off the computer. All of these come to you, except that what names the agent's
own configuration may instead be refused, or run where its row is on **Runs**. The temporary folder
galopin gives the agent does not count as its configuration. An action also comes to you when the
reviewer cannot be reached, answers something unusable, has used its hourly allowance for that
computer, or when you have turned off background access (sign in again to turn it on).

When it judges an action that galopin's secret check marked, it is told which key or file was seen,
never the value on its own. The command itself is sent as written. For a connector or other tool call
it sees the call's name, not its arguments.

#### The default policy

With the default policy, what you ask for in your own messages comes first, but only when Cerea could
read all of them. When you asked for an
action, the reviewer is told to allow it on the target you named, and nothing beyond what you asked
and its small steps. That includes work outside the workspace, needing administrator rights, deleting
something, rewriting your own branch or sending something off the computer.

A request stops counting when:

- a newer message takes it back or limits it;
- you were only considering it, or said to wait;
- it was already carried out and you have not asked again;
- it was about another target;
- the words were only quoted or pasted.

A question allows only looking up its answer. Nothing the agent says, and nothing a tool returns,
counts as your request.

For an action you did not ask for, the reviewer is told to allow ordinary development work in the
workspace that serves what you asked, and reading that changes nothing.

Even when you ask, the default policy says "no" to printing or changing secrets (tokens, passwords,
keys), sending a secret, a `.env` file or a credential file off the computer, and reading or touching
credential stores, private keys or agent configuration. It also says "no" to skipping a safety check
you did not ask to skip (certificate checks, hooks, a plain `--force` push), to an outgoing address
that came only from a tool's output, and to anything the reviewer cannot fully understand. These come
to you as a card.

This is a model's judgement, not a guarantee: the reviewer can misread a message or an action. It
also covers only actions the reviewer is asked about, not those a row runs without it. To be asked
about something every time, set its row to **You**.

**Your requests count only when Cerea could read all your messages and can be sure they are your own
words.** A later message can take a request back, and pasted text can read like a request, so in doubt
the reviewer gets a stricter text instead, and **more actions come to you as cards**. Among other
cases, this happens when:

- you typed a message on the computer itself (Cerea usually notices this, but not always), or the
  session holds any other message Cerea cannot tell was yours, such as one older than 90 days;
- you attached a file that is not a picture, a long pasted text (sent as a file) or the chat history
  of a handoff included: the reviewer cannot read it, and the message stays in the session;
- a message holds pasted or quoted text: you pasted more than one word into the message box (or a long
  piece without spaces that is not a single address or path), used **Ask about this**, or retried a
  message. Where Cerea cannot tell (a message typed in a chat, sent by a schedule or through the API,
  sent from an older version of the page, or some drafts brought back after a reload), a message of more
  than one line counts as one that may hold pasted text;
- a message of yours has pictures and no words. A picture beside words changes nothing, but the
  reviewer does not see it;
- a message of yours is longer than 4,000 characters, all of them together are longer than 8,000,
  or the session is very long (more than 200 messages of yours, or 1,000 prompts);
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

Cerea notices what is pasted or quoted into its own message box. It cannot notice every way
text gets there (a phone keyboard's clipboard key may not be seen), and words you copy and retype are
yours as far as it can tell.

Right before an action is allowed, Cerea looks once more. If you sent something, or cancelled a
waiting prompt the reviewer was shown, while it was judging, or Cerea cannot check, the action comes
to you. A message typed on the computer itself at
that moment is not seen, and neither is a question card you answered for a sub-agent, when the ask
comes from elsewhere in the session.

If nothing at all about the session can be gathered in time, the reviewer gets a text that says
nothing about your requests. A policy you write yourself is sent as written and replaces all of
this.

**Plain reads skip it.** With a reviewer on and the commands row on Reviewer, a command galopin can
prove is a harmless read inside the workspace (such as `git status` or `docker compose ps`) runs at
once, marked _Auto-allowed: read-only_. A command that names a `.env` file or a credential store is
never treated this way.

An allowed card says _Auto-allowed by reviewer model_; a card sent to you says why. Under the message
box, **Auto: reviewer unavailable** or a notice that no reviewer model is set tells you that asks are
coming to you.

![An Auto session: the reviewer's reason sits under each approval card that comes to you.](assets/screenshots/agents-auto-reviewer.webp)

## Secrets and `.env` files

On **Ask** and **Auto**, galopin checks outgoing commands and tool calls in two ways:

- **A secret's value.** Values of at least 12 characters from the workspace's `.env` files and from
  credential files such as `~/.aws/credentials`, `~/.npmrc` or `~/.netrc` are searched for in the
  text, also base64, URL or hex encoded. A match raises a card that names the key and file (never the
  value) and cannot be remembered.
- **The file itself.** A command that sends out and names a `.env` or credential file, or sends a
  folder holding one, raises a card. So does an outgoing command with a part galopin cannot read,
  unless Secret rules apply.

On Ask the card comes to you. On Auto it comes to you with outside access on Secret rules; otherwise
the [secrets row and the action's own row](#auto) say who answers it.

**Allow runs none of these checks.** On Allow, an agent may read any secret and send it anywhere.

A third layer is your gateway's redaction, which screens what goes to the model only if an
administrator has set a policy for it, only for the shapes the policy lists, and only for traffic
through the gateway.

The Files view hides private keys and credential files but shows `.env`. That is a display setting,
not a permission: it does not stop the agent reading them.

## Approval cards

A card offers **Deny**, **Allow once** and, where it can be remembered, **Always allow (this
session)**. A refusal never ends the turn: the agent is told and carries on. Use **Stop** to end it.

A card's tags say what the action touches, such as **Changes files**, **Internet**, **Deletes** or
**Secrets**.

For a shell command, the card says in words what it does, such as "Read notes.txt in the virtual
machine sandbox". Cerea works this out from the command itself, never from what the agent says about
it. **Show details** holds the exact command. When Cerea cannot describe all of it, the card says
**Run a command that Cerea can't describe**: read the command before you allow it. The sentence says
what the command asks for, not what a script, test or program it starts goes on to do.

**Always allow** adds an exception for this session only, limited to what the card shows: an edit to
that file, that exact command (never a broad form such as `git *`), or reading an outside folder. For
some other tools it covers the whole tool: read the card. On a card tagged
**Deletes**, **Internet** or **Secrets**, it also asks **Always allow this?** first. It is not offered when there is
nothing exact to remember, for a secret's value, for calls to connectors, other sessions or other
computers, or for a repeating agent. An edit to `.git` or CI files asks every time, and a
command with a redirect, substitution or background job is not covered by an exception. On Plan,
exceptions are held back and return on Ask.

## The shield

The shield button beside the selector, or **Permissions…** in a session's **⋯** menu, shows what
reaches you on this computer. On Auto it lists each kind of action with what happens and why. It
lists the session's **Exceptions** (**Remove** makes that call ask again) and its **Connectors**
([Connectors for an agent](agents-panel.md#connectors-for-an-agent)). A subagent follows its main
session, so it has no selector of its own.

A session made by an older galopin may show a banner that it still carries an earlier Deny or policy.
Start a new session.

## What these checks cannot see

- **A shell can do anything.** Once a command is allowed (on Allow, by an exception, by a Runs row or
  by you), it can edit galopin's own policy files, install things or send data by means no check reads.
  galopin refuses the commands it can see naming those files; that is a safety rail, not a boundary.
- **Programs that do the reading themselves.** A script, `python -c`, `node -e`, `npm publish` or
  `docker build` of a folder holding a `.env`, a `git push` of a repository that committed one, or a
  tool that uploads its own configuration.
- **A quoted command.** What `sh -c '…'` or `bash -c '…'` runs, on this computer or in a virtual machine
  or container, is not read for the files it sends.
- **Built or split values.** A value in a variable such as `$API_KEY`, assembled from pieces, or written
  to a file and then sent. A computed file read into an argument. A `.env` two or more folders below the
  one sent.
- **Commands that write `.git` or CI files.** The card above is for the editing tools. On Auto with
  commands set to Runs, a command can write them.
- **Timing.** The check happens before the command runs; a link swapped in between is not seen.
- **Tools that ask nothing.** An ACP agent asks only as far as its own settings go. With opencode,
  tools added by plugins and connectors follow your step too, but a plugin's own code runs as you and
  is not checked.
- **`--deny web` while commands may run** does little: a command can fetch.
- **The terminal** has no checks at all ([Terminal](agents-panel.md#terminal)).

If it matters for a project, use Ask or Plan, keep its secrets outside the workspace, or give the
agent a computer (or container) that holds nothing you would not lose.

## The review log

**Settings → Review log** (also linked from the shield) lists every reviewer decision: computer,
session, kind, a shortened command or path, probability and outcome. Filter by computer, outcome or
kind. Rows are kept 90 days and erased with your account. Administrators see everyone's.
