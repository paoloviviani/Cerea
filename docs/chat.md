# Chat

!!! info "For everyone"

    The everyday chat: your list of chats, models, limits, approvals and appearance.

Cerea is a chat over the models your administrator offers. Everything that costs something (a reply,
a chat title, reading a document, a search) is charged to you and your billing group.

- Files, images and dictation: [attachments](attachments.md).
- Web search, memory, the plan and helpers: [search, tools and helpers](chat-tools.md).
- Prompts on a timetable: [schedules](schedules.md).

## Chats

![A new chat: the logo and name above the composer, with the starter suggestions.](assets/screenshots/chat-new-chat.webp)

The sidebar has the logo at the top (it goes home) with **New chat** beside it. Where
[coding agents](agent-machines.md) are on, the arrow at the end of that line also offers **New session**. Below
are **All chats**, **Tools** and **Resources**, then **Projects** and **Computers** (with agents):
click a name for the full page, and the arrow at the end of its row to open or close the list. Then
comes one list of your chats and agent sessions, newest first, under date headings. Your name is at
the foot.

- A chat in a project shows the project's name, and is in the project too.
- A chat that started agent sessions shows **Needs you** or **Working**. Opening a chat marked
  **Needs you** takes you to what the agent asks.
- A session you started yourself has its own row, with its computer's name, for 30 days after it was
  last active.
- Click your name for a small usage summary, **Settings**, **Admin** (administrators), **Console**
  (where you may use it), the theme switch, **Reload** and **Sign out**.
- Press Ctrl-K (⌘K on a Mac) to jump to a chat, project, agent session, schedule or settings page by
  typing part of its name. Ctrl/Cmd + Shift + O starts a new chat. Ctrl-/ (⌘/ on a Mac) or F1 opens
  the [help guide](#help).
- A chat keeps the model it was started with.
- [Projects](knowledge.md) group chats that share instructions and knowledge.

### Find a chat

The **Chats** page (**All chats** in the sidebar) lists all your chats, newest first, with title, last use, model and project. Type
in the search box to narrow it.

- Titles are searched as you type. What you and the assistant wrote is searched once you finish a
  word (type a space, press **Enter** or pause). Matches show a short piece of the message.
- Capitals and accents do not matter. Words are matched whole: `run` does not find _running_.
- Several words must all be in the chat. Use quotes for an exact phrase, and `-` before a word to
  leave out chats that have it.
- Reasoning, tool results and attachment contents are not searched. A colleague's chats in a shared
  project are on that project's page, not here.

Each row's `⋯` menu has **Move to project…**, **Remove from project** (when it is in one) and
**Delete**.

**Titles.** Cerea names a chat after its first turn. **Regenerate title** in the chat's `⋯` menu asks
again. It is not offered for a title you typed, which Cerea never replaces.

### Archive and delete

**Archive** (in a chat's `⋯` menu) takes a chat out of your lists without deleting it. Find it under
**Chats → Archived**, where you can **Unarchive** or **Delete** it, and search only the archive.

- Archiving a chat that is in a project **takes it out of the project**, and unarchiving does not put
  it back.
- Sending a message in an archived chat unarchives it.
- A schedule that posts to an archived chat keeps running, and does not unarchive it.
- Its artifacts leave the **Artifacts** tab until you unarchive it.
- Archived chats are still included in your data export, where that is offered.

To act on several chats at once, press **Select** on the Chats page, tick them, then archive,
unarchive or delete. The Projects page can delete several projects the same way.

**Deleting is for good.** It removes the chat with its attachments, the text read from them, the
files code made and its search index. **Delete all chats** (Settings) includes chats in projects.
Deleting a **project** deletes the chats you started in it, unless you tick **Keep the project's
chats as regular chats**.

### Save a chat

The **In this chat** panel has **Save this chat**: a Markdown or JSON file, with the assistant's
thinking, and tool calls if you ask for them.

### Send while a reply is being written

You do not have to wait for a reply to end. Type your next message and press **Enter** or **Send**:
it waits above the box and is sent even if you close the page meanwhile.

![A message waiting above the box while the reply is being written.](assets/screenshots/chat-waiting-message.webp){ loading=lazy }

- While the assistant works with tools, it reads your message at the next step: the reply stops
  there, your message follows it, and a new reply carries on with the work, taking your message into
  account. Working [helpers](chat-tools.md#helpers) do not hold it up: they carry on in the
  background, and their results come to the chat when they finish. Any other long step, such as a
  timer, has to end first.
- While the assistant is only writing, your message is sent when the reply ends.
- The pencil takes a waiting message back into the box, to change it. The cross drops it.
- Several waiting messages are sent together, as one. A chat holds at most 10.
- **Stop and send**, under the arrow beside **Send**, ends the reply and sends your message at once.
- If you press **Stop**, or the reply fails, what was waiting goes back into the box instead of being
  sent.

To drop what the assistant is doing instead, use **Stop and send**. While it waits for your approval
or an answer, you can send as before.

## Models and effort

The model button in the message box opens the list of models. Up to ten models are all listed. With
more, you see the current one and your recent picks (six at most), a search field and **More
models**. Choosing a model there changes it **for that chat** only. To set the model new chats start
on, open it in **Resources → Models** and use **Set as default**.

Some names in the list stand for several models ([aliases](https://paoloviviani.github.io/Pystino/model-aliases/),
Pystino). A chat stays with the one that answered it, and moves if it fails or after a pause of 30 to
60 minutes by default.

For a model that thinks, **Effort** in the same menu offers the levels it takes, plus **Default**
(the model's own). Effort is per chat.

- The administrator declares which levels a model takes. A model with nothing declared offers
  **Low**, **Medium** and **High**.
- If your earlier choice is not offered by a model, the nearest level is used.
- If a model still refuses a level, a card says so. **Change thinking level** picks another and tries
  again.

If a model wrongly refuses images or tools, open it in **Resources → Models** and change **What it may
do** (use tools, image input, reasoning). The switches are yours alone.

### Custom models and instructions { #custom-models }

Both are under **Resources → Models**, in **Your custom models**.

**Instructions for every chat.** One text box, sent with every chat message, whatever the model. It
is not used by the Agents panel or to name chats. If your administrator wrote instructions for every
chat, they come before yours; you may see them as **From your administrator**.

**Custom models.** A name, an **original model** (any model you can use, but not another custom
model), your **instructions** and an optional description. Only you can see it, and it is removed
with your account.

- It appears in the model lists beside the others and keeps the original model's abilities (images,
  tools, effort). The provider only ever sees the original model.
- Open one to change it, make it the default or delete it.
- **Delete** one and its chats carry on with the original model.
- If the original model is removed, chats on your custom model use the default model until you pick
  another.

The model is given, in order: the administrator's instructions, yours, the custom model's, then the
project's.

### Your own keys

If your group allows it, **Your providers and models** (in **Resources → Models**) opens the console,
where you add your own providers and models. They are private to you, say **Your key** in the list and
ids starting with `my/`, and work like any other model in chats, projects and schedules. A custom
model cannot be based on one. They use your own API key, so they are not counted against your group's
limits, and only you see their usage.
[Bring your own key](https://paoloviviani.github.io/Pystino/byok/) has the details.

## Your billing group, usage and quotas { #your-billing-group }

![The user menu shows your allowance for the period.](assets/screenshots/user-menu-quota.webp)

![Settings, Usage tab: your allowance, quotas and spending.](assets/screenshots/settings-usage.webp)

Every request is billed to one of your groups, and the group decides which models you are offered.
Choose it under **Settings → Usage**, in **Billing group**. The model list follows at once, and a
model the new group cannot use falls back to the first one available.

**Settings → Usage** shows your allowance, your limits, what you spent and your share of group limits
that are charged per member. Limits on a whole group or on the whole service are listed without
figures. Each limit says whose it is: **Everyone** is the one every user has, **Set by you** is your
own, and a limit on one model or provider names it.

**Set your own quota** in the console (**Add a quota**, or **Quotas** on an API key). It can only
make your limits tighter, never looser.
[Quotas you set yourself](https://paoloviviani.github.io/Pystino/your-quotas/)
explains the options.

**When you reach a limit,** the reply that crosses it still completes. The next one fails and says
whose quota is used up (yours or your group's), and points to **Settings → Usage** or your
administrator. A used-up quota is different from a short rate limit, which only asks you to wait.

## How long one message can work

While the assistant uses tools to answer one message, it stops at the first of these:

- **80** rounds of tool calls;
- **20 minutes**;
- **2.5 million** tokens. What is new counts in full. Each round also sends the whole chat to the
  model again, and that part counts for a quarter, or for a tenth where the provider reports that it
  read it from its cache;
- the model's context window being 95% full, where its size is known.

It then says that it stopped and what is left. Write "continue" to carry on. These limits are fixed.
A reply that runs over **30 minutes** in all ends with an error; your administrator can change that one.
After a stop for the context window, large tool results may be shortened so the answer fits; if the
provider still refuses, the reply fails with an error. The time [helpers](chat-tools.md#helpers)
work does not count against either time.

**When an answer stops on an error** (a used-up allowance, a provider failure, a limit), the text and
steps written so far stay on screen. **Retry** answers again from scratch. **Continue** keeps them and
goes on from there.

## Long chats

When a chat gets close to what the model can read at once (its context window), the assistant
writes a summary of the oldest messages and, from then on, is sent that summary instead of them. The
answer where it happened says **Earlier messages were summarized for the assistant**. Press **Show
summary** there to read it.

Your chat is unchanged: you still see every message. The assistant no longer does. A summary can
lose details, so if one matters, attach the file again or say it again. The summary is written by
the same model, on your usage, like any other reply. Your administrator sets how full the window
gets first.

This needs a model whose context window is known.

A long chat opens on its newest messages, and older ones appear as you scroll up. Ctrl+F (⌘F on a
Mac) brings in all of them. Find from the browser's menu, printing and **Select all** cover only the
messages shown so far, so press Ctrl+F first.

In a wide window, with a mouse or trackpad, a chat with three or more of your messages has a thin
column of short lines at its right edge, one for each message you wrote. Point at a line to see the
question and the start of the answer, and click it to go there. With the keyboard, Tab reaches the
column, the arrow keys move along it and Enter goes to the message.

![The column of lines at the right edge of a long chat, with one question and its answer shown.](assets/screenshots/chat-rail.webp){ loading=lazy }

## Tool approvals

![An approval card in a chat: what the tool wants to do, with Deny on the left and Allow for this chat and Allow once on the right.](assets/screenshots/chat-approval-card.webp)

Some tools act outside the chat, so by default the assistant asks first. The card shows what it wants
to do, and for a web page or a picture the whole address and why you are asked. You choose:

- **Deny**;
- **Allow for this chat**: this tool, for the rest of the chat;
- **Allow once**.

**A card you leave unanswered is denied** after a time limit (one hour unless your administrator
changed it).

**What never asks:**

- A [connector](connectors.md) tool that only reads. The connector marks it read-only, so add
  connectors you trust. No setting changes this.
- Python run [in your browser](pyodide.md): it can reach nothing but PyPI, for packages, and cannot act outside the chat.

The assistant asks before opening a web page that neither you nor a search result supplied, and before
a connector tool that writes or acts.

**Change it for one chat** with the shield in the message box: **Ask**, or one more choice.

- **Allow** runs calls without asking, creating a [schedule](schedules.md) included. A few still ask:
  actions such as paying or sending in [browser use](browser-use.md), and images if your administrator
  requires it.
- **Auto** is offered instead where your administrator chose it. A reviewing model checks each call
  that would change something, lets it run, or asks you when it is not sure. It never refuses on its
  own.

**Default for new chats…** in the same menu opens **Settings → Chats → Asking before acting**.

**When nobody can answer:** a [helper](chat-tools.md#helpers) pauses and asks you. A
[background task](chat-tools.md#background-tasks) stops and waits for you. A
[scheduled chat](schedules.md) has nobody to ask.

A warning on a card that it contains the value of a secret means: allow it only if you meant to send
it.

## Language

The interface is in English or Italian. It uses your choice in **Settings → Language and location**; with none, your browser's language, then English. **Use my browser's language** goes back
to following the browser. The assistant answers in whatever language you write in.

## Appearance

![Settings: Appearance.](assets/screenshots/settings-appearance.webp)

**Settings → Appearance**:

- **Theme:** System, Light or Dark. Kept in this browser.
- **Accent colour:** Blue, Violet, Teal, Green, Rose or Orange.
- **Sidebar:** **Flat** or **Contrast** (default).
- **Background pattern:** **None** (default), **Glow**, **Bold** or **Starlight** (moving lights,
  still when your system asks for reduced motion). Patterns are off when your system asks for reduced
  transparency or more contrast.

Accent colour, sidebar and pattern follow you to every device. Long messages of yours fold behind
**Show more**.

**Settings → Chats** has **How replies appear** (smooth or as they arrive), **Paste text directly**
(see [attachments](attachments.md#attaching-files)), **Vibration**, **Use web search when available**,
**Document reader** (for your attachments) and **Let code install extra Python packages**.

## Finding a setting { #settings }

**Settings**, **Resources** and **Administration** work the same way. On a phone each opens on a list
that shows the current values; choose a row to open it. On a wide window the list stays on the left.

- **Back to chat**, on every screen, returns to the chat you came from. The arrow above a screen's
  title, and your phone's Back button, go up one level.
- Switches and choices are saved when you make them, and **Saved** appears. Text you type is saved
  with **Save**, in the bar that appears at the bottom; **Discard** undoes it.

## Redaction

Your administrator may hide personal data from the model, or block messages that contain secrets
(such as an API key).

- Names and numbers hidden from the model can come back as placeholders like `<PERSON_…>`.
- A blocked message is refused without being sent.
- The **i** under an answer turns **yellow** when values were hidden and **red** when the request was
  refused. The [turn details](chat-tools.md#turn-details) say what was hidden, by which rule, and
  whether each value was restored in the answer. **See all redactions** opens the console's page.
- **Show hidden values in the turn details** (**Settings → Chats**, off by default) also lists
  each hidden value. They are kept with the chat, and never go into a Markdown or data export.

Coding agent sessions have no turn details.

## Notifications

Cerea can tell you on your phone or desktop when a long answer is ready or a scheduled chat ran, even
with the tab closed. Turn it on per device under **Settings → Notifications**; see
[Notifications](notifications.md).

## Help

Click **Help** at the foot of the sidebar, or press Ctrl-/ (⌘/ on a Mac) or F1, to open the help
guide from any page.

- Type to search Cerea's documentation and read matching sections beside the list.
- Choose **Ask AI** (or press **Tab** or **Enter**) to ask a question answered from the
  documentation. You can switch the model from **Model** in the panel.
- **Ask AI** uses your available models and is charged to you and your billing group, just like a
  chat reply.
