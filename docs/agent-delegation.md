# Delegating work

!!! info "For users using the Agents panel"

    How a coding session hands work to subagents and to other sessions, and how a chat starts agents.
    The panel is on [The Agents panel](agents-panel.md) and what asks you on
    [Permissions](agent-permissions.md).

| Way                                                                         | What it is                                                   |
| --------------------------------------------------------------------------- | ------------------------------------------------------------ |
| [Subagents](#subagents)                                                     | A task inside the session, shown as a card in its transcript |
| [Delegates](#sessions-that-talk-to-sessions)                                | A separate session the agent starts; its answer comes back   |
| [Handoff, second opinion, committee](#handoff-second-opinion-and-committee) | Ready-made ways to use delegates                             |
| [From a chat](#starting-agents-from-the-chat)                               | The chat starts or prompts a session on your computer        |

The session tools are on once a computer is paired. After
`galopin policy set --no-agent-tools` on the computer, it has none of them.

## Subagents

A subagent appears as a card where the agent called it, with its title and status. Expand it to read its
own transcript.

With opencode, subagents run in the background: the parent's turn can end while they work, and the panel
shows each as running, waiting for you or done. When one finishes it reports to the parent in a marked
automatic message, which starts a new turn if the parent is idle. **Stop** interrupts the parent only;
stop a child from its own row. After `galopin policy set --no-background-subagents`, a computer has no subagents at all.

A subagent has no permission selector of its own: it follows the main session's step from its first
call. Its selector is shown disabled.

## Sessions that talk to sessions

An agent can start a session, send a message to one, read what one said and clean up the ones it started,
on the same computer. You see "Spawned…", "Sent to…", "Read…" and "Cleaned up" cards linked to the other
session.

- **Listing** sessions needs no approval.
- **Reading** returns the other session's recent user and assistant text only (no tool calls, outputs or
  attachments), at most 50 messages and 32 KB.
- **Starting** shows you the title, mode and full prompt. **Sending** shows the target, the full message
  and how many agent sends deep the chain is.
- **Cleaning up stops and deletes** sessions this one started, and theirs. It cannot be undone, and asks
  no card within that tree. It cannot touch other sessions, and Plan refuses it.
- A new session runs in the same workspace with the spawner's permission step and its "always" answers,
  never more. `plan` mode gives a read-only delegate.
- A session and the one it started (its **delegate**) read and message each other without a card. When the
  delegate finishes a turn its spawner started, its final answer appears in the spawner's transcript, with a
  notice if it fails or waits for you. What you type in the delegate yourself is not reported.
- A session that messages another one it did not start, on the same computer, gets the answer back by
  itself: the final answer of the turn that takes the message appears in the sender's transcript, or a notice
  if it fails, the message is withdrawn or lost, or the other session is deleted. If you stop the other
  session, nothing is sent. If your message and the agent's are handled in the same turn, the sender sees
  that turn's final answer. Sessions on your other computers do not send answers back.

Otherwise each call follows the session's step: Plan refuses, Ask shows a card (there is no "always"),
and Auto and Allow run it. On Ask and Auto, reading or messaging a session in
another workspace always asks, and so does a message sent by a subagent. See [Permissions](agent-permissions.md). A message
that arrives while the target is working is folded into its turn; its transcript marks it as from another
agent.

!!! warning "What this does not protect"

    The limits and cards apply to the agent's tools. A shell command you approve can do anything you can
    on that computer. Text one agent sends becomes part of another's context.

### Limits

- A spawned session can spawn once more; its child cannot. At most **three** spawned sessions are live
  under one starting session, and six can be started in ten minutes.
- Past three messages back and forth, every further send asks (on Allow it runs).
- More than five sends, or five reads, a minute to the same session are refused.
- A prompt or message over 8 KB is refused.

## Sessions on other computers

With more than one computer, an agent can list, read, message and start sessions on another of
**yours**, through Cerea.

- **Whether you are asked follows the calling session's step.** Plan refuses; Ask shows a card; Allow goes
  ahead without one; Auto goes ahead too, with or without an approval model. Listing
  never asks. A message can reach a session on **Allow**, which may then act on it without asking you.
- **A card is also shown** when Cerea has no record that you chose that step for the session (it was set on
  the computer itself, or more than 90 days ago), and until **both** computers run a galopin that supports
  this. The card shows the computer, workspace, session and the full message or prompt. There is no
  "always". Answer it in Cerea: an answer given on the computer itself does not count.
- The other computer marks the message as coming from an agent on another computer, allowed by you or by the
  permissions you set. A session started this way begins on **Ask**, inherits no "always" answers and does
  not report back.
- Limits: 8 KB a message, three hops between computers, five sends or reads a minute per pair, 30 requests a
  minute per computer. An offline computer gets an error; nothing is queued.
- Turn it off for yourself under **Resources → Agent coordination permissions** (**Let my agents talk to my other
  computers**), or on one computer with `galopin policy set --no-relayed-coordination`.

## Delegate profiles

A **profile** is a name, a model and, on a computer with [several agents](agent-engines.md), the agent: it says
what a delegate runs on. A computer has up to 32, one of which can be the default.

To set them, open **Agents and profiles** on the computer's card on the **Computers** page: **New profile**, or
**⋯** on a profile to edit it, make it the default or remove it. With an older galopin, use the computer's **⋯** menu
in the sidebar, **Profiles**. Each row has **Default**, **Name** (lowercase letters, digits, `_`, `-`, up to 32
characters), the agent where there are several, and **Model**. **Save** replaces the whole set. The dialog is read-only, and says why, when the computer is offline, has no agent tools or runs an
old galopin, or when its profiles could not be read. If one agent's models cannot be read, the dialog says so and
that agent's profiles stay as they are.

A profile keeps the agent it was saved with: changing the computer's default agent moves none.

A named profile runs the delegate on its agent and model; no name uses the default; with no default the delegate
uses the spawner's agent and model. A chat that [starts a session](#starting-agents-from-the-chat) on the computer uses its default
too, unless you ask for another model. A wrong name or an unavailable model refuses the start and lists the profiles. A profile changes
the agent and the model only, never what the delegate may do. A profile is also offered in the **Agent** list of a
[new session](agents-panel.md#sessions).

## Handoff, second opinion and committee

Ask the agent for these in words.

- **Handoff.** The whole job goes to one delegate with a full brief; the session tells you where it runs and
  ends its turn. The report arrives by itself.
- **Second opinion.** A delegate in **plan** mode checks the session's work or conclusion, optionally on a
  different profile. The session tells you where they differ.
- **Committee.** Two or three delegates answer the same question independently. Their answers come back in one
  message when all have reported, or after 15 minutes (the agent can set 1 to 60); a late one arrives on its own.
  Each member costs one delegate and, under Ask, one card. It is all or nothing against the limits above.

## Schedules an agent makes

An agent can list, create, change and delete schedules that run on its computer, as you. What asks you first and
the limits are in [Schedules](schedules.md#schedules-made-by-agents). They are labelled **Created by an agent in …**.

## Starting agents from the chat

With coding agents on and a computer paired, a chat can hand work to your computers. Ask it in words: it can
list your computers, workspaces and sessions, start a session, send one a prompt, read the result, stop one
and delete one it started.

- It picks the computer and workspace from the conversation and asks you if it cannot tell (with one online
  computer and one workspace it uses those).
- It starts the session and returns at once. The chat keeps a card with its state, [**Follow here**](agents-panel.md#follow-a-session-from-a-chat) and **Open session**;
  sessions are also listed under **Background work**, or **Completed** once finished, in the chat's [**In this chat** panel](artifacts.md#the-artifacts-panel).
- On a computer with several [agents](agent-engines.md), it uses the one you ask for, else the default profile's,
  else the computer's default.
- The model is the one you ask for. If you name none, it is the computer's default
  [profile](#delegate-profiles) (when the session runs on that profile's agent), your own providers' models included; with no default profile, the **Model**
  under **New coding sessions**; with neither, the computer's own default.
- It begins in the step set under **New coding sessions** (**Begin in**). The chat never changes an existing
  session's permission step, and cannot choose yours, except to start on Plan.
- If the computer does not offer the profile's model, or your default model, nothing is started: the chat lists the models it does offer
  and asks which to use. In a scheduled chat it only says so and names them. A computer reads its model list
  again when galopin restarts.
- Ask it to stop and it stops a session this chat started or prompted, with its subagents and the commands
  they left running in the background (not those meant to stay running, such as a server), and declines what
  they are waiting for you to answer. It asks no approval. It cannot stop other sessions: use the session's menu under **Computers**.
  Sessions that session started on its own keep running. It says stopped only once nothing is seen at work,
  which takes a few seconds; when it cannot check, it says it does not know.
- Ask it to delete or clean up sessions and it deletes the ones this chat started, **without asking you to
  approve**: the session and its transcript are gone for good, files on the computer stay. A session still
  working is stopped first and is deleted only once stopped. It refuses sessions this chat only prompted or did
  not start, and ones another chat has prompted since: delete those under **Computers**. It says deleted only
  when the computer confirms it: if the engine cannot delete sessions, or refuses, it says the session was not
  deleted, and if the computer does not answer it says it does not know. An older galopin on an engine other
  than opencode cannot confirm a delete; updating it fixes that. Sessions a deleted one had started on its own
  keep running, and it says so, or says that it could not check. A scheduled run, or a turn the chat starts by
  itself, cannot delete sessions, also after you approve something in it: ask in the chat, or delete them under
  **Computers**.
- The sessions a chat starts are its own: [deleting or archiving the chat](agents-panel.md#rename-archive-delete-remove)
  takes them with it. Those a session it deleted had started stay the chat's.
- Starting and sending follow the chat's tool approval setting; listing and reading never ask. A scheduled chat
  set to ask refuses to start or send.
- It reaches only your computers, needs a sign-in from the last 7 days, and records each start, send, stop and delete.

**When a session ends**, the chat that started or last prompted it picks up by itself, shows the result and any
approval it needs, and sends you a notification. A chat picks up each time a session it started ends, until
another chat sends that session a message; for a session it only sent a message to, it picks up once per message. A session has not ended while its subagents or
[background commands](agents-panel.md#commands-left-running) still work; commands left running on purpose do
not hold it, and the chat is told how many there are. Waiting for an approval does not count as ending. Sessions that
end together make one pick-up, at most 20 an hour per chat. It runs on the background access your sign-in gives:
if the card says **Sign in to allow it**, press it, or the chat is only marked unread. Manual tool approval
parks tool calls as cards; always-allow runs them.
