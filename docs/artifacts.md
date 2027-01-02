# Artifacts

!!! info "For everyone"

    Previews, documents, tables, decks and files the assistant hands you, and how to find, keep and
    share them.

An **artifact** is a self-contained thing the assistant makes for you (an app, a document, a diagram,
a table, a deck, an image or a file), shown in a panel beside the chat. There are two sorts: **text
artifacts**, which the model writes, and **file artifacts**, which running code produces.

| You want to                | Go to                                              |
| -------------------------- | -------------------------------------------------- |
| Edit a written document    | [Documents](documents.md)                          |
| Get a Word, Excel or PDF   | [Word, Excel, PowerPoint and PDF files](office.md) |
| Change a table             | [Tables](#tables)                                  |
| Present or export a deck   | [Slides](#slides)                                  |
| Send someone a link        | [Sharing an artifact](#sharing-an-artifact)        |
| Find something from before | [The Artifacts tabs](#the-artifacts-tabs)          |

## Text artifacts

| Kind            | Shown as                                        |
| --------------- | ----------------------------------------------- |
| **HTML**        | a live page                                     |
| **React**       | a live component                                |
| **Mermaid**     | a diagram                                       |
| **SVG**         | a preview                                       |
| **Markdown**    | a [document](documents.md) you can edit         |
| **Table** (CSV) | a grid you can edit and export to Excel         |
| **Slides**      | a deck you can present and export to PowerPoint |
| **Code**        | source, not previewed                           |

HTML, React and other previews run in a **sandboxed frame with no network access**: no cookies, no
storage, no requests out, no remote images. See
[what rendered artifacts can do](pyodide.md#what-rendered-artifacts-can-do).

Whether a model makes artifacts follows its setting under **Resources → Models**: on for a model
that can call tools unless set otherwise.

### Versions

**Each reply makes at most one version**, however many times the assistant changes the artifact while
answering. A new reply, or **Regenerate**, starts another. The panel keeps the history, lets you move
between versions and shows what changed against the one before.

### How the assistant sees artifacts

The assistant gets a one-line note for each past change, plus the current text of up to three
recently changed artifacts (about 15% of the model's context at most). It can read any other one,
including an earlier version, and is asked to change only what needs changing. A
[deleted version](#deleting-older-versions) cannot be read.

### Tables

![A table in the side pane, with Edit and Excel buttons](assets/screenshots/office-table.webp){ loading=lazy }

A **table** is a grid of data (CSV) you can sort and filter. Press **Edit** to change it: type in any
cell, **Add row**, delete a row with its bin, then **Done**. Your changes are saved as a version of
their own, and the assistant reads them. While the assistant works on the table, the grid is
read-only.

**Excel** downloads it as a workbook with a styled header row, filters, a frozen first row, fitted
widths and plain numbers stored as numbers. It holds no formulas: a cell starting with `=` stays
text. For formulas, several sheets or charts, ask for an [Excel file](office.md).

### Slides

![A slide deck in the side pane, a two-column slide, with the PDF and PowerPoint buttons under it](assets/screenshots/office-deck-light.webp#only-light){ loading=lazy }
![A slide deck in the side pane, a two-column slide, with the PDF and PowerPoint buttons under it](assets/screenshots/office-deck-dark.webp#only-dark){ loading=lazy }

A deck is written in Markdown (slides separated by a line of `---`, speaker notes after `Note:`) and
shown in the sandboxed frame, so it works offline. This is the default for any request for a deck or
presentation. Ask for something **interactive or animated** and the assistant writes an HTML deck
instead, which you change by asking.

- **Two columns:** a line of `|||`, with a blank line before and after, splits a slide. The `##` title
  stays on top.
- **Step through** with the arrows, arrow keys or swipe. **Esc** (or **O**) shows an overview.
- **Present full screen** takes the whole screen (on a phone, the window).
- **Speaker notes** show in a drawer (**N** or **S**). There is no separate speaker window.
- **Formulas:** LaTeX between `$...$`, `$$...$$`, `\(...\)` or `\[...\]` is typeset. A price such as
  `$5 and $10` stays text.
- **Download** saves the slides' source.
- **Look:** ask for a theme: **Cerea**, **Cerea dark**, or reveal.js's **white**, **black**,
  **simple**, **moon**, **solarized** or **dracula**. Your administrator can set a brand colour, font
  and logo under [Administration → Slides](chat-admin.md#slides).
- A deck's own scripts, event handlers, remote images, styles and embedded frames are removed.

**PowerPoint** (Markdown decks, where the document service runs) downloads an editable `.pptx`, one
slide per `---`, in real layouts, with speaker notes. A slide written in HTML keeps its text, lists,
pictures and tables but not its colours or positions; the panel names those slides first. Items that
cannot be placed are left out and counted. An HTML deck has no PowerPoint button: ask for a
PowerPoint file instead.

**PDF** downloads a PDF with selectable text where Gotenberg or the [headless browser](browser.md)
is set up. Otherwise it opens a print view: choose _Save as PDF_ and turn on background graphics. The
arrow beside it offers **Print with speaker notes** and **Download PDF as pictures** (made in your
browser; the text cannot be selected). A server-made PDF can differ by a few pixels from what you
presented.

## File artifacts

A file made by running code (a spreadsheet, a PDF, a chart) has a card with its name, kind and size.
Click or tap anywhere on the card to open the file in the side panel, where **Download** is. A file
that cannot open there has **Download** on its card instead.

- **Versions follow the name.** Writing `report.pdf` again makes v2; an identical file adds nothing.
  Within one reply it is still one version.
- **A card opens what it showed**, even after later versions exist.
- **Files are kept for 90 days** by default, across reloads and devices. An administrator sets the
  period, or no expiry, under [Administration → Storage](chat-admin.md).

To edit a PDF yourself, see [Editing a PDF yourself](office.md#editing-a-pdf-yourself).

### Images

A PNG, JPEG, GIF or WebP from a run is shown **inline** under its card; click it to see it full screen. Charts arrive this way (see
[Charts](pyodide.md#charts)). **SVG is never shown inline**, because it can carry script: click to
preview or download.

## Shown by a coding agent

An agent in the [Agents panel](agents-panel.md) can show you a page, deck, document, table, diagram,
component, image or file it made, as the same card and panel with the same sandboxed preview. When
you first open it, **Cerea keeps a copy**, within the limits on [Running the Agents
panel](code-panel.md):

- it opens with the computer offline, has versions, and is listed in the Artifacts tab;
- Word, Excel and PowerPoint files, PDFs and images open in the file view (Office files cannot be
  edited here);
- a **Markdown** or **CSV** copy can be edited and written back to the computer, when it is online,
  allows saving and the file has not changed meanwhile;
- the copies, and their share links, go with the session, the computer or your account.

## Deleting older versions

**Delete older versions** (the bin at the bottom of the panel, in your own chats) deletes every
version of an artifact except the current one. It asks first and cannot be undone.

- **A version with an active share link is kept**, whatever the audience. Revoke the link first if you
  want it gone.
- The numbers of the remaining versions do not change.
- A card for a deleted version says so and offers **Open the current version**.
- File bytes are freed unless another file uses the same content. Chat messages are not changed.

An administrator can also cap the versions kept per artifact under
[Administration → Storage](chat-admin.md): older ones are removed hourly, except shared ones. There
is no limit by default.

## The Artifacts panel

![A table artifact open in the side panel next to the chat.](assets/screenshots/chat-artifact-table.webp)

The chat's menu opens **In this chat**: the artifacts and files this chat made, the helpers the
assistant started, the agent sessions and saving the chat. Each row opens the artifact with its
versions; files have their own **Download**. Files older than the retention period are gone.

**Background work** lists what runs on its own for this chat:

- **Background tasks:** state (Working, Needs you, Done, Failed, Interrupted, Cancelled), with
  **Open**, **Cancel** and **Resume**. When one ends the chat tells you, with a notification if you
  have those on.
- **Coding-agent sessions:** title, computer, state, **Follow here** and **Open session**. **Archive** and **Delete**
  work as in the [Agents panel](agents-panel.md).
- **Schedules:** whether each is on and when it runs next.

Helpers and background tasks that are **Done**, and agent sessions that have finished (**Idle**), move
under **Completed**, near the end of the panel. It is closed until you click it. What failed or needs
you stays in view, and so do helpers and tasks that were stopped or cancelled, and a session on an
offline computer whose state is not known. A session that starts working again returns to the list by
itself.

### Archive or delete a helper or task { #archive-or-delete }

The **⋯** menu of a helper or background task appears once it has finished. Cancel a task that is
still working first. You can also ask the assistant in the chat to archive, restore or delete them.

- **Archive** takes it off the list. It moves under **Archived**, at the end of the panel, where you
  can open it, **Unarchive** it or delete it. **Unarchive** puts one that is done back under
  **Completed**. A task the assistant continues returns to the list by itself.
- **Delete** asks first, then removes the transcript for good. The assistant cannot open or continue a
  deleted task. The chat itself does not change: a helper's card stays, with its steps and answer, and
  says **Transcript deleted**, and a task's result stays wherever the assistant already read or
  reported it. To remove that too, delete the message or the chat.

## The Artifacts tabs

To find something from an older chat, use an **Artifacts** tab:

- on a **project's page**, for your own chats in that project;
- on the **Chats** page, for chats in no project.

Each row is one artifact, newest first, with its kind, versions, chat and date. Its name opens it in
that chat; the download button saves the latest version. Filter by name at the top. Attachments are
not listed, only what the assistant made.

Only your own chats are listed, without archived ones. A colleague's artifacts in a shared project are
not shown. To remove an artifact, delete its chat; to free its history, use
[Delete older versions](#deleting-older-versions).

## Sharing an artifact

!!! info "For everyone"

    You can give anyone a link to one artifact, without sharing the chat.

**Share link…** in the panel's header makes a link to the version you are looking at. It is a
**frozen copy**: later changes do not appear unless you press **Update to latest version**. It never
includes the chat, the prompt or other artifacts. A link to a file made while the assistant is still
working follows that reply to the finished file.

![The Share link dialog: a preview, who can open it, when it expires, and a note on exactly what the link shows.](assets/screenshots/chat-share-dialog.webp)

Choose:

- **Who can open it:** **Signed-in users of this site** (default) or **Anyone with the link**.
- **Expires:** after 7, 30 or 90 days, or never.
- **Copy link now.** It is shown only once. Later you can change audience and expiry, **Update to
  latest version**, **Revoke**, or **Replace link** (a new link; the old one stops working).

Changing the audience can give the link a new address: the dialog shows it.

**Settings → Shared links** lists your links with views and **Revoke**. Administrators see and can
revoke every link, and can turn sharing off for everyone. Deleting a chat deletes its links. A link
to a file made by code lasts as long as the file is kept.

| Kind                               | A visitor gets                                         |
| ---------------------------------- | ------------------------------------------------------ |
| Markdown, tables, code, files      | a read-only page with **Download**                     |
| HTML, React, slides, diagrams, SVG | the page, running in a sandbox with no access to yours |

Every shared page carries a band it cannot remove: _Shared from &lt;this site&gt; by &lt;your
name&gt;._ Pages are not indexed, send no referrer and set no cookies. Views are counted roughly.
Who made, changed, revoked and opened a link is logged, never the content.

**Files an agent showed** share the same way, once Cerea holds a copy of the version you are viewing.
The link works with the computer offline. It ends when that version is removed, including by the
automatic limit of 20 versions of a file, and when the session, computer or account goes. The
administrator's switch covers these links, and so does the coding-agents switch.

### Where links live

The operator chooses, with `./configure`. **Signed-in links** always use the app's own address.
**Anyone links** use a separate **subdomain** if one is set up. That is safer, because shared pages
never share an address with the app's cookies; on the app's own address, shared HTML is isolated only
by the browser sandbox. See [Configuration](configuration.md#artifact-share-links) and
[the deploy kit](deploy-kit.md#artifact-share-links).
