# Search, tools and helpers

!!! info "For everyone"

    What the assistant can do besides writing: search, memory, plans, helpers and tools, and how to see what an answer cost.

## Web search and reading pages { #web-search-and-web-fetch }

![A chat answered with web search, showing the cited source.](assets/screenshots/chat-web-search.webp)

The assistant searches the web whenever it needs to, as long as your administrator has set up a search
service. There is no search button in the message box. To stop it, turn off **Use web search when
available** in **Settings → Application settings** (on by default; applies to all your chats). A
[project](knowledge.md) can also switch it off for its chats, while your own setting wins when it is
off.

- Searches are charged to you.
- A model that cannot use tools cannot search.
- Where the search service supports it, the assistant can narrow results by date, language or site.
- If your account has no search service, the setting is greyed out and says so.

The assistant can also **open a page** you pasted or a search found, and read it. Pages on private and
internal network addresses are refused. Some sites stay empty without JavaScript; whether Cerea has a
browser to read those depends on your deployment.

It can **get pictures** too. Ask for a page with its photos, for example "make a Word document of this
recipe, with the pictures": each picture it fetches appears in the chat as a file, and it can put it in a
Word, Excel, PowerPoint or PDF file. It gets the main pictures of a page it read in the chat without
asking you again. It also does not ask for an address you wrote, a result of a search in the same chat,
or a page it already read there. SVG drawings are not saved as pictures.

### Links not seen in the chat { #unseen-links }

When a reply ends, a small mark can appear after a link: **Not seen in this chat**. The address did
not appear in anything the chat read or was given: your messages and files, instructions and project
knowledge, searches, pages, connector results and earlier replies. The assistant may have made it up
or remembered it wrongly. Check the link before you rely on it.

A link without the mark is not verified. It only means that the address appeared somewhere in the
chat, not that the page exists or says what the reply says. Where Cerea cannot tell, it does not mark:
for example when the assistant was shown a picture, such as one you attached or a page of a scanned
PDF. Replies written before this check have no marks.

## Location

**Settings → Application settings → Location** lets the assistant use where you are, for weather, local time and
nearby places. It is off by default.

- **A place I type**, for example "Torino, Italy" (up to 100 characters).
- **From this device**: your browser asks permission. Your position is rounded to about 1 km, read when
  you open a chat, and not stored by Cerea.

While it is on, your place and time zone go to the model provider with every chat message. It applies
to chats only.

## Memory

Memory keeps short **facts about you** ("I reply in Italian") and gives them to every chat. It is
**off until you turn it on**, in **Resources → Memory**. If there is no such tab, your administrator has
switched memory off.

- With it on, just say "remember that…" or "forget that…". You see the change in the chat and can
  undo it.
- The **Memory** tab shows exactly what the model sees. Add, edit and delete facts there.
- A fact is at most 400 characters and you can keep 200. If they do not all fit (1,500 characters),
  the oldest stop being sent, and the tab marks them.
- Turning memory off stops it being used and written, but keeps the facts. Delete them on the tab.
- Never keep a password or key there: every chat sees it.

For more than a list, use a [knowledge base](knowledge.md). A project has its own shared
[notes](knowledge.md#project-notes).

## Skills

A [skill](skills.md) is a saved way of doing a task. The assistant uses one when your request matches,
or when you write `@skill-name`.

## The plan { #plans }

For work with several steps, a model that can use tools keeps a **plan**: a short list of steps, one in
progress, ticked off as it goes. It stays in the chat, so you can ask to change it. There is nothing to
approve, and it does not change what the assistant may do.

## Helpers

The assistant can hand a self-contained part of a job to a **helper** (also called a sub-agent): a
second run of a model that sees only the brief it was given and returns only its answer. A research
helper searches the web, reads sources, checks them against each other and cites them.

Each helper is a card in the answer, with its title, its model, what it is doing and, when done, its
answer and steps. **Stop** ends the message and every helper with it.

You can also ask the chat to tidy up: it can archive, restore or delete its helpers and background
tasks, with the same effect as [in the panel](artifacts.md#archive-or-delete). It asks for no
confirmation first, and a delete cannot be undone. A scheduled run, or a turn the chat starts by
itself, can archive but not delete, also after you approve something in it.

### What a helper did

**Open transcript** on the card, or **Open** on its row in the **In this chat** panel (under
**Helpers**, or **Completed** once it is done), shows in the side pane what it was asked, what it wrote and each tool call, with arguments and result. A failed or
refused call shows why. It updates while the helper works. Recognised passwords and keys are hidden
(not all may be), long results are shortened, and the transcript is kept as long as the chat, unless
you [delete it](artifacts.md#archive-or-delete).

![A helper's transcript open beside the chat.](assets/screenshots/helper-transcript.webp){ loading=lazy }

### What a helper can use

Web search, reading pages and your [connectors](connectors.md). It cannot run code in your browser,
make a plan or start helpers of its own. The assistant may give it another model you can use (never a
custom model).

When it needs a tool that writes or acts, it **pauses and asks you**, on a card naming the helper. Deny
it and the helper carries on without it. **Allow for this chat** covers all helpers. Several helpers
ask one at a time. The time you take does not count against the helper's limits.

### Limits

| Limit                           | Value      |
| ------------------------------- | ---------- |
| Helpers running at once         | 3          |
| Helpers started for one message | 10         |
| Tool calls per helper           | 100        |
| Time per helper                 | 30 minutes |
| Web pages read per helper       | 20         |

- A helper also stops when its model's context window is full. It then answers with what it has.
- There is no token limit of its own, so a helper can cost much more than one answer. Your quotas
  apply.
- Its page reads are counted apart from your message's own 20 and from other helpers. After 20 it can
  still search. Reading a page's structure, where a headless browser is set up, counts towards the same 20.
- A page that failed for good (not found, refused, too large) is not fetched again; after a timeout it
  gets one more try.
- Helper time does not count against the message's time limit, so such a message can run much longer
  than usual.
- A helper you move to the background starts its counts again.

Your administrator can turn helpers off. Coding agents have their own, separate
[delegation](agent-delegation.md).

## Background tasks { #background-tasks }

For long jobs, the assistant can start a **background task**: a helper that keeps working after the
answer is written, even if you close the tab. You can also press **Continue in background** on a
running helper's card. When the task finishes or fails, the chat is woken and the assistant reports.

- Tasks are listed under **Background work** in the **In this chat** panel, with their state (Working,
  Needs you, Done, Failed, Interrupted, Cancelled), and can be cancelled or resumed there, and
  [archived or deleted](artifacts.md#archive-or-delete) once they are not working. Done ones are folded
  under **Completed**, near the end of the panel.
- A task cannot ask you a question. If it needs a tool you have not allowed, it ends **Needs you** and
  the chat asks on its own card.
- **Stop** on the message does not stop a task.
- You can have **3** tasks running at once (your administrator can change this). A restart of the
  server interrupts running tasks.
- A long task uses your background access, like a [scheduled chat](schedules.md#background-access).

## Tools

**Tools**, near the top of the sidebar, has four pages: [Schedules](schedules.md), **Document
extraction**, **Transcription** and **Speech**. Extraction and transcription do on demand what a chat
does with an attachment, charged to you, under the same limits and privacy rules.

**Document extraction.** Choose a PDF, a Word, Excel, PowerPoint, OpenDocument or EPUB file, or a PNG,
JPEG or WebP image (up to **30 MB**), and get its text. For a PDF you can give a page range (`3`,
`2-4, 7`); a reader that cannot pick pages reads, and bills, the whole document. Copy the text or
download it as `.md` or `.txt`.

**Transcription.** Choose an audio file (MP3, M4A, WAV, OGG/Opus, FLAC, WebM) or a video (MP4, MOV,
M4V, 3GP, WebM, MKV) up to **25 MB**. Pick the language if you know it. Download the text as `.txt`;
there is no subtitle file.

**Recent** keeps each extraction and transcription run, with the file and its results, **until you
delete it**. **Open** shows the result again; **Run again with these options** reuses the stored file.
Running the same options again costs nothing. Deleting an entry removes the file and results for good.

**Speech.** Type up to **10,000 characters**, pick a voice and a speaking speed (0.25 to 4), and get an
MP3 or WAV file to play or download, charged to you. If the model lists no voices, type a voice ID or
leave **Voice** empty for the default one. The audio is not kept: download it before you leave the
page. It needs a speech model, and a Pystino version with speech support.

## Steps in an answer

What the assistant does shows as short lines in plain words, such as **Searched the web**. Open one
for what went in, what came back and the tool's own name. Connector tools are shown under their own
names.

## Turn details

The small **i** under an answer shows the model, input, output and reasoning tokens, time to the first
token, speed, cost and total time. In an answer with helpers, the token counts include theirs, and a
**Helpers** row shows their share. Time to first token and speed are the chat model's only.

The **cost** may appear a moment after the answer ends. It covers the answer's model calls, helpers,
[summaries of a long chat](chat.md#long-chats) and generated images, but not the chat title, coding agent work or your own-key models. "—" means it is not
available.

The **i** turns yellow or red when [redaction](chat.md#redaction) acted on the turn.
