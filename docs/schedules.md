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
  **Allow**, it is created at once. On **Auto**, a reviewing model lets it through or shows you the card
  when it is not sure. When a scheduled reply goes on after you answer its card, a schedule
  it proposes always shows a card.

Give it a name, a prompt and a timetable: every N hours, daily, weekdays, weekly or a cron expression,
never closer than **15 minutes**, in the time zone you choose. **Stop after (runs)** switches it off
after that many runs, so 1 makes a one-time reminder.

You can switch a schedule off and on, edit it, delete it, or press **Run now** (which does not count
towards **Stop after**).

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
cancels a planned check. A schedule you switched off stays off. The History marks these runs **Extra
check**.

An extra check that finds the chat or session still working, the computer offline, or your access
expired, is tried again 15 minutes later, or with the schedule's next run if that is sooner. Each try
counts as one of the 20, so after about 5 hours it gives up: the History shows each try. An agent that
you moved to stricter permissions than its schedule has can still plan a check, but not leave a note.

A chat run can also make another schedule, under the same rules as any tool that needs approval:
allowed on **Allow**, left to the reviewer on Auto, refused on **Ask**. A schedule made by a run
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
  setting is not **Ask each time**. Where your administrator chose **Auto**, the reviewing model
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

**Stop background access for schedules**, in **Settings → Application settings**, switches your chat
schedules off. It does not sign you out. Turning one on again, or signing in again, gives access back.

!!! warning "Stopping it stops more than schedules"

    The same access is used by [background tasks](chat-tools.md#background-tasks), by your reviewer for
    coding agents (its cards then come to you) and by connected apps, which ask you to sign in again.

If your sign-in service provides no background access, chat works as usual and schedules say so.

## Agent schedules

An agent schedule sends a prompt to a session on one of your computers. Choose the **computer**, a
**workspace** (or **New workspace…**, created when you save), and **A new session each run** or one
existing session. Then the agent mode, model, permission mode and prompt. With an existing session, each
run sets that session's mode, model and permission, and they stay set afterwards.

The run uses the computer's own credential and rules, and whatever the computer refuses stays refused.
Nothing runs in the chat.

### Permission mode

- **Plan:** reads only.
- **Ask:** stops at the first approval and **waits**, with a card in **Needs you**. Nobody is watching,
  so use this only if you will answer.
- **Auto:** each kind of action runs, goes to your reviewer or comes to you, as set in **Resources →
  Agents**. Use this for work that must finish on its own.

Some actions always come to you (edits to CI configuration or `.git`, repeated actions). What touches a
secret can too, depending on your rows. See [Permissions](agent-permissions.md).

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

| The agent wants to                           | Plan    | Ask  | Auto                                             | Allow |
| -------------------------------------------- | ------- | ---- | ------------------------------------------------ | ----- |
| List schedules                               | runs    | runs | runs                                             | runs  |
| Create one                                   | refused | asks | as you set for **Agents**, in Resources → Agents | runs  |
| Create one from a session a schedule started | refused | asks | as for **Create one**                            | runs  |
| Create one, in a run of a run's schedule     | refused | asks | asks                                             | runs  |
| Plan another check of its own schedule       | runs    | runs | runs                                             | runs  |
| Pause or delete the schedule that started it | runs    | runs | runs                                             | runs  |
| Change, pause or delete any other            | refused | asks | asks                                             | runs  |

With a reviewer on, an Auto card can go to it first ([Permissions](agent-permissions.md)). A computer set
up to refuse agent actions refuses all changes.

**Limits:**

- **5** running schedules made by agents per computer.
- **10** changes an hour per computer. Past that, only pausing, deleting and planning another check
  still work.
- **5** changes in ten minutes per session, pausing and deleting included.
- A schedule is never looser than the session that makes or changes it, and only runs on that computer.
- They count towards your own limit below.

## History

Each schedule's **History** lists every run, whether it fired or not, with why, and links to the chat or
session. Runs are kept for 90 days. Three failures in a row switch a schedule off, and the reason is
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
