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
- Ask the assistant: "remind me every Friday at 4 pm to send the report". It shows a card, and the
  schedule exists only if you press **Create schedule**. There is no "allow for this chat" here.

Give it a name, a prompt and a timetable: every N hours, daily, weekdays, weekly or a cron expression,
never closer than **15 minutes**, in the time zone you choose. **Stop after (runs)** switches it off
after that many runs, so 1 makes a one-time reminder.

You can switch a schedule off and on, edit it, delete it, or press **Run now** (which does not count
towards **Stop after**).

## Chat schedules

**Where it runs:**

- **Continue this chat** (default): each run posts into the chat, with its earlier messages.
- **A new chat each time**: each run starts a chat on the same model and project.
- **A dedicated chat for this schedule**: the first run makes a chat named after the schedule, and
  later runs post there. If you delete it, the next run makes a new one.

A run that finds its chat still answering is **skipped**. If you delete the chat a schedule
**continues**, the schedule is switched off.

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

**Settings → Application → Background access for schedules → Stop** switches your chat schedules off.
It does not sign you out. Turning one on again, or signing in again, gives access back.

If your sign-in service provides no background access, chat works as usual and schedules say so.

## Agent schedules

An agent schedule sends a prompt to a session on one of your computers. Choose the **computer**, a
**workspace** (or **New workspace…**, created when you save), and **A new session each run** or one
existing session. Then the agent mode, model, permission mode and prompt.

The run uses the computer's own credential and rules, and whatever the computer refuses stays refused.
Nothing runs in the chat.

### Permission mode

- **Plan:** reads only.
- **Ask:** stops at the first approval and **waits**, with a card in **Needs you**. Nobody is watching,
  so use this only if you will answer.
- **Auto:** each kind of action runs, goes to your reviewer or comes to you, as set in **Resources →
  Agents**. Use this for work that must finish on its own.

Some actions always come to you (credential files, writes to CI or `.git`). See
[Permissions](agent-permissions.md).

### When a run does not happen

| Situation                                    | Result                          |
| -------------------------------------------- | ------------------------------- |
| The computer is offline                      | recorded as missed, not made up |
| The last session is still working or waiting | skipped                         |
| The workspace or chosen session is gone      | failed                          |
| The computer was removed                     | schedule switched off           |

### Schedules made by agents

A coding agent can list, create, change, pause and delete schedules on its own computer. The list
marks them **Created by an agent in ‹session›**.

- Listing never asks. Creating follows the session's permission: on **Ask** you get a card showing the
  whole schedule.
- A scheduled session creating a new schedule always asks, unless it is on Allow.
- A session may pause or delete the schedule that started it without asking ("stop when you are done").
- An agent cannot make a schedule looser than its own session, keeps at most **5** running ones per
  computer and changes schedules at most 10 times an hour (pause and delete do not count).

## History

Each schedule's **History** lists every run, whether it fired or not, with why, and links to the chat or
session. Runs are kept for 90 days. Three failures in a row switch a schedule off, and the reason is
shown on it.

After Cerea itself was down, one late run is made up only if it is under half the interval late (at
most an hour); otherwise it is recorded as missed.

## Limits and switches

- **20** schedules per user, chat and agent together.
- Your administrator can change that number, or switch scheduling off for everyone. Off, nothing runs,
  the pages and menu items disappear, and schedules are kept. See
  [Administering the chat](chat-admin.md).
- Every scheduled prompt starts with one line added by Cerea, naming the schedule, its timetable and
  when it last ran. Your prompt follows.
