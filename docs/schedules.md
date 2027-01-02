# Schedules

!!! info "For everyone"

    Prompts sent on a timetable, to a chat or to a coding agent session, with nobody at the screen.

A **schedule** sends a prompt of yours again at set times: "every Monday at 08:00, summarise the news
on space travel". Every signed-in user can have **chat** schedules. **Agent** schedules need the
[Agents panel](agents-panel.md). Both are listed under **Tools → Schedules**, filtered with **All ·
Chats · Agents**.

![The Schedules page with a chat schedule and an agent schedule.](assets/screenshots/schedules.webp)

## Creating a schedule

- **New schedule** on the Schedules page.
- **Schedule…** in a chat's `⋯` menu, or **Schedule this…** in an agent session's menu.
- Ask the assistant: "remind me every Friday at 4 pm to send the report". Your **Asking before
  acting** choice for the chat decides what happens. On **Ask**, it shows a card and the schedule exists
  only if you press **Create schedule**. There is no "allow for this chat" here, so each one asks. On
  **Allow**, it is created at once. On **Auto**, the approval model lets it through or shows you the card
  when it is not sure. When a scheduled reply goes on after you answer its card, a schedule
  it proposes always shows a card.

Give it a name, a prompt and a timetable: every N hours, daily, weekdays, weekly or a cron expression,
never closer than **15 minutes**, in the time zone you choose. **Stop after (runs)** switches it off
after that many runs, so 1 makes a one-time reminder.

The switch in the list turns a schedule off and on. Open the schedule to edit it, delete it, or press
**Run now** (which does not count towards **Stop after**).

## Checking again, and stopping

A run can change when its own schedule runs, without asking you, in every permission
mode (a computer set up to ask about or refuse agent actions still does):

- **Check again**: if what it was asked to watch is not finished, it plans one extra run, 15 minutes
  to 30 days ahead, and can leave a note for it. The Schedules page shows **Checks again** with the
  time and the note. Planning again replaces the earlier plan.
- **Stop**: when its job is done for good, it switches the schedule off. A chat also says why on the Schedules page.

It cannot change the prompt, the timetable, where it runs or the permission mode. An extra run does
not count towards **Stop after**; a schedule that had switched off at that number comes back on for
the one extra run. After **20** extra checks in a row no more can be planned until the timetable runs
again, or you edit the schedule or switch it on. Switching a schedule off, or changing its timetable,
cancels a planned check. A schedule you switched off stays off. The history marks these runs **Extra
check**.

An extra check that finds the chat or session still working, the computer offline, or your access
expired, is tried again 15 minutes later, or with the schedule's next run if that is sooner. Each try
counts as one of the 20, so after about 5 hours it gives up: the history shows each try. An agent that
you moved to stricter permissions than its schedule has can still plan a check, but not leave a note.

A chat run can also make another schedule, under the same rules as any tool that needs approval:
allowed on **Allow**, left to the approval model on Auto, refused on **Ask**. A schedule made by a run
cannot make more, and the runs of one schedule may keep at most **3** running.

## Chat schedules

**Where it runs** (the **Chat** list; from a chat's menu, that chat is already chosen):

- **One of your chats**: each run posts into it, with its earlier messages.
- **A new chat each time**: each run starts a chat on the same model and project.
- **A dedicated chat for this schedule**: the first run makes a chat named after the schedule, and
  later runs post there. If you delete it, the next run makes a new one.

A run that finds its chat (or the last run's chat) still answering is **skipped**. A schedule is
switched off if you delete the chat it posts into, or lose access to its project.

### What a run may do without anyone to approve

A run acts as you: your models, quotas, billing group, instructions, server connectors, web search and
document tools. It cannot ask you a question, and it cannot run Python in your browser. (Where your
deployment runs code on the server, it can run code.)

Tools that need approval depend on the schedule's **Permission mode**:

- **Ask** (default): they are refused, and the assistant says that step needs you.
- **Allow**: they run as they would for you. Only offered when your own **Asking before acting**
  setting is not **Ask each time**. Where your administrator chose **Auto**, the approval model
  decides, and a call it would send to you is not run.

!!! warning "Allow only for work you trust"

    A web page, document or connector answer the run reads can try to steer a tool.

A schedule is never looser than your own setting, or than the chat when the assistant proposed it. A
refused call does not stop the run.

The assistant may keep at most **3** running schedules per chat and make 10 an hour. You must have
signed in within the last **7 days** to make or change schedules.

### Where the answer is

In the chat. A chat that a schedule answered has a dot in the sidebar until you open it. With **A
scheduled run finishes** turned on in [Notifications](notifications.md), you are also told. If the
chat is open when a run starts, the answer appears there.

### Background access

A scheduled run has no signed-in browser, so it uses **background access** that your sign-in leaves
behind (your sign-in service may show a consent screen for it, once per browser). If it stops working,
chat schedules stay on but each run is **skipped** ("sign in again") until you sign in again. Skipped
runs are not made up.

The same access is used by [background tasks](chat-tools.md#background-tasks), by your approval model for
coding agents and by connected apps.

If your sign-in service provides no background access, chat works as usual and schedules say so.

## Agent schedules

An agent schedule sends a prompt to a session on one of your computers. Choose the **computer**, a
**workspace** (or **New workspace…**, created when you save), and **A new session each run** or one
existing session. A new session runs the [agent](agent-engines.md) the schedule stores: where the computer has
several, **Agent** starts on its default. An existing session keeps its own. Then the model, permission mode and prompt; **Plan** only reads, and a computer with
opencode agents of your own also offers those as the agent mode. With an existing session, each
run sets that session's model and, unless you keep the session's own, its permission mode and agent mode. The
permission mode and agent mode come back when the run ends; the model stays. If the agent does not take the model,
the prompt is not sent and the run is marked failed.

Changing the computer's default agent moves no schedule; one made before schedules stored an agent keeps the
default of that time. If the stored agent is still starting when a run is due, the run waits for it, about a minute at most; if it is not running, the run is marked failed. A schedule
made over the API or by an agent without naming one stores the default of that moment (an agent's own schedule
keeps the session's agent).

The run uses the computer's own credential and rules, and whatever the computer refuses stays refused.
Nothing runs in the chat.

### Permission mode

For an existing session the first choice is **The session's own**: each run uses the setting the session is on
at that moment, and changes nothing. A new schedule on an existing session starts there. With a new session each
run, it starts from your **Begin in** setting under **Resources → New coding sessions**.

- **Plan:** reads only.
- **Ask:** stops at the first approval and **waits**, with a card in **Needs you**. Nobody is watching,
  so use this only if you will answer.
- **Auto:** routine actions run, and your approval model, if you have one, decides commands, outside access and
  secrets ([what Auto does](agent-permissions.md#auto)). Use this for work that must finish on its own.
- **Allow:** the agent never asks. Only what the computer always refuses is
  [refused](agent-permissions.md#limits-that-always-hold). It can read secrets and send them anywhere, and
  nobody is watching, so choose it only for work you trust.

When a run on an existing session ends, the session goes back to the permission mode and agent mode it had. If
the computer is offline then, that happens when it is back. If you change either yourself in the meantime, your
choice stays and the other still goes back. A run on **The session's own** is marked failed while an earlier
run's permission mode cannot be put back.

On Auto, some actions always come to you (edits to `.git`, repeated actions). Without an approval model, commands,
and anything that would send a secret off the computer, come to you too. See [Permissions](agent-permissions.md).

### When a run does not happen

| Situation                                    | Result                          |
| -------------------------------------------- | ------------------------------- |
| The computer is offline                      | recorded as missed, not made up |
| The last session is still working or waiting | skipped                         |
| The workspace or chosen session is gone      | failed                          |
| The computer was removed                     | schedule switched off           |

### Schedules made by agents

A coding agent can list, create, change, pause and delete schedules on its own computer. The list
marks them **Created by an agent in ‹session›**. In a scheduled run it can also check again, as
above; pausing or deleting the schedule that started it is how it stops.

**What asks you** (the card shows the whole schedule, or what changes):

| The agent wants to                           | Plan    | Ask  | Auto                  | Allow |
| -------------------------------------------- | ------- | ---- | --------------------- | ----- |
| List schedules                               | runs    | runs | runs                  | runs  |
| Create one                                   | refused | asks | runs                  | runs  |
| Create one from a session a schedule started | refused | asks | as for **Create one** | runs  |
| Create one, in a run of a run's schedule     | refused | asks | asks                  | runs  |
| Plan another check of its own schedule       | runs    | runs | runs                  | runs  |
| Pause or delete the schedule that started it | runs    | runs | runs                  | runs  |
| Change, pause or delete any other            | refused | asks | asks                  | runs  |

With an approval model on, an Auto card can go to it first ([Permissions](agent-permissions.md)). A computer set
up to refuse agent actions refuses all changes.

**Limits:**

- **5** running schedules made by agents per computer.
- **10** changes an hour per computer. Past that, only pausing, deleting and planning another check
  still work.
- **5** changes in ten minutes per session, pausing and deleting included.
- A schedule is never looser than the session that makes or changes it, and only runs on that computer. An
  agent cannot set **Allow** for new sessions. A schedule that uses another session's own setting can be
  given a prompt, or started, only by a session on Allow.
- They count towards your own limit below.

## History

Open a schedule to see its history: every run, whether it fired or not, with why, and links to the chat
or session. Runs are kept for 90 days. Three failures in a row switch a schedule off, and the reason is
shown on it.

After Cerea itself was down, one late run is made up only if it is under half the interval late (at
most an hour); otherwise it is recorded as missed.

## Limits and switches

- **20** schedules per user, chat and agent together. A prompt can have up to 8,000 characters.
- Your administrator can change that number, or switch scheduling off for everyone. Off, nothing runs,
  the pages and menu items disappear, and schedules are kept. See
  [Administering the chat](chat-admin.md).
- Every scheduled prompt starts with one line added by Cerea, naming the schedule, its timetable and
  when it last ran. Your prompt follows.
