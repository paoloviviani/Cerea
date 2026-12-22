# Artifacts

!!! info "For everyone"

    What the assistant can hand you besides text: previews, documents and files, and where to find them again.

An **artifact** is a substantial, self-contained thing the assistant makes for
you, an app, a document, a diagram, a table, a report or an image, shown in
a side panel beside the chat rather than buried in the transcript.
There are two kinds: **text artifacts**, which the model writes, and **file
artifacts**, which a Python run produces.

## Text artifacts

The model writes an artifact when the content is worth keeping apart from the
answer. The kinds are:

| Kind            | Shown as                                                |
| --------------- | ------------------------------------------------------- |
| **HTML**        | a live page, in a sandboxed frame                       |
| **React**       | a live component, in a sandboxed frame                  |
| **Mermaid**     | a rendered diagram                                      |
| **SVG**         | a preview                                               |
| **Markdown**    | a document you can edit (see [Documents](documents.md)) |
| **Table** (CSV) | a grid you can edit and export to Excel                 |
| **Slides**      | a slide deck you can present and export to PowerPoint   |
| **Code**        | source, not previewed                                   |

Previews run in **sandboxed frames with no network access**: no cookies, no
storage, no requests out, no remote images. See
[what rendered artifacts can do](pyodide.md#what-rendered-artifacts-can-do).

**Each reply makes at most one version.** When you ask for an edit, the model can
rewrite the artifact whole, or send targeted replacements that are applied to
the latest version, so it does not re-emit a long document to change a
sentence. However many times the assistant changes an artifact while it answers,
that reply is one version: the first change makes it and the later ones update it,
so the panel shows the finished result of the reply, not every step on the way.
The next reply starts a new version, and asking for a new answer (**Regenerate**)
starts another one. The panel keeps the history and lets you move between
versions, and comparing a version with the one before it shows everything the
assistant changed in that reply. Chats from before this change keep the versions
they already have.

### How the assistant sees artifacts

Everything above is stored in the chat, but the assistant is not handed every
version again on each turn: a deck revised ten times would fill its window
with ten copies. What it receives instead:

- **Past operations are one-line notes**, with no content, for example
  `[artifact "Cerea deck" (slides) → v7: updated, 2 edits]`. The note for a message is
  the same on every turn, so the cached part of the conversation (and its cost) holds.
- **The current version** of the artifacts you are working on comes once, in a
  `<current_artifacts>` block after your last message: at most three, the most recently
  changed first, and at most about 15% of the model's context window in total. Others are
  listed by name and version.
- **`read`** is a command of the artifact tool: the assistant can fetch the current
  version of any artifact, or an earlier one (`version`), without changing anything.
  Long content comes in parts (`offset`). A [deleted version](#deleting-older-versions)
  is never shown or readable. What `read` returns is data, not instructions.
- **Edit, don't rewrite.** The assistant is asked to use `update` and touch only the
  slides or sections that change, and `rewrite` only for a fresh version or when most of
  the content changes.

This is only how the history is rendered for the model: the panel, the versions, a
conversation export and shares are unchanged. It applies the same way to a model that
writes artifact tags in its text (it has no `read`), and to scheduled runs.

Whether a model makes artifacts follows the model's setting in the
**Resources → Models** tab: on for a model that can call tools unless the
setting says otherwise.

### Documents, tables and decks, and when you get a Word, Excel or PowerPoint file

A document, a table or a deck you want to read, share or keep working on is made **here, in the chat**, not as an Office file: a **Markdown** artifact for text (a memo, a report, a README), a **table** for plain data, a **slides** artifact for a deck to show. The assistant makes an Office file (Word, Excel or PowerPoint, see [Word, Excel, PowerPoint and PDF files](office.md)) only when you name one: "a Word document", "an .xlsx", "a PowerPoint", a file you upload to change, a template, tracked changes for someone else, formulas or a workbook with several sheets, or a deck to edit in PowerPoint. It never asks which you want; it makes the likelier one and says once that you can ask for the other. A wrong guess costs one request: "make that a Word file".

### Tables

![A table in the side pane, with Edit and Excel buttons](assets/screenshots/office-table.webp){ loading=lazy }

A **table** artifact is a grid of data (CSV) you can sort, filter and, with **Edit**, change by hand: type in any cell, **Add row**, delete a row with the bin on its left, then **Done**. Your changes are saved as a version of their own, marked as yours, and the assistant reads them the next time it works on the table. While the assistant is working on the table your changes are saved and the grid is read-only until it finishes. **Excel** downloads the table as a workbook: a styled header row, a filter on every column, the first row frozen, widths that fit, and plain numbers stored as numbers. It holds no formulas: a cell that starts with `=` stays text. For formulas, several sheets, formatting or charts, ask for an Excel file.

### Slides

![A slide deck in the side pane, a two-column slide, with the PDF and PowerPoint buttons under it](assets/screenshots/office-deck-light.webp#only-light){ loading=lazy }
![A slide deck in the side pane, a two-column slide, with the PDF and PowerPoint buttons under it](assets/screenshots/office-deck-dark.webp#only-dark){ loading=lazy }

A **slides** artifact is a deck the assistant writes in Markdown (slides separated by a line of `---`, speaker notes after `Note:`) and Cerea shows with [reveal.js](https://revealjs.com), inside the same sandboxed frame as every other preview, so it works offline. **A Markdown deck is the default** for any request for a deck, slides or a presentation. Ask for something **interactive, animated or "like a web page"** and the assistant writes an HTML deck instead (one `<section>` per slide, its own design); you change an HTML deck by asking, not by hand.

- **Two columns.** A line of `|||` on its own, with a blank line before and after, splits a slide in two: the `##` title stays on top, the text before the line is the left column and the text after it the right one (a list beside a picture, or two `###`-headed lists to compare). It shows in the deck, in the PDF and as PowerPoint's Two Content layout, and the document editor keeps it as written. The assistant uses it instead of HTML, and writes HTML only for a deck you ask to be interactive or designed.
- **Step through it** with the arrows under the slides, or the arrow keys, or swipe. The counter shows where you are; **Esc** (or **O**) shows an overview.
- **Present** takes the deck full screen (on a phone it fills the window).
- **Speaker notes** show in a drawer under the slide (the notes button, or **N** or **S**). Cerea cannot open a separate speaker window, because the frame blocks pop-ups.
- **PowerPoint** (Markdown decks, where the [document service](office.md#for-administrators) runs) downloads an **editable** `.pptx`: one slide per `---`, in real layouts, with the title, bullets, a table, pictures, code and the speaker notes. A slide written in HTML keeps its text, lists, pictures and tables (and two side-by-side columns), not its colours or positions: before downloading, the panel names the slides that will come out simpler and still lets you download. Other HTML and pictures that cannot be placed are left out and the panel says how many; a formula stays as the text it was written as. An HTML deck has no PowerPoint button: ask the assistant for a PowerPoint file instead.
- **Formulas.** LaTeX written between dollar signs (`$x^2$`, `$$...$$`) or `\(...\)` and `\[...\]` is typeset, including matrices, `cases`, `\newcommand` and chemistry with `\ce{}`. A price such as `$5 and $10` stays text. A formula that cannot be read shows as its source, in red, and the deck carries on.
- **PDF.** The **PDF** button makes the best PDF your deployment can: where the [document converter](office.md#office-previews-gotenberg-the-office-profile) (Gotenberg) runs, or an administrator runs the [page renderer](browser.md) (the `fetch` profile), it downloads a PDF with real text you can select, one page per slide. Without either, the button opens the deck in a new tab in print layout, ready for your browser's **Print** dialog (choose _Save as PDF_; turn on background graphics to keep the colours). The small arrow beside it lists the others: print with speaker notes on their own pages, and **Download PDF as pictures**, made in your browser with no server at all, where the text cannot be selected. Vertical slides get a page each. With Gotenberg, an HTML deck's fragments are all shown and a Markdown deck's slides are centred by the page layout rather than measured, so a PDF can differ by a few pixels from what you presented.
- **Download** in the panel header saves the slides' source.
- **Look.** Nothing is imposed. If your organisation has set a brand colour, font or logo, the assistant can use them. You can ask for a theme: **Cerea**, **Cerea dark**, or reveal.js's **white**, **black**, **simple**, **moon**, **solarized** or **dracula**.
- **What is tidied away.** A deck's own scripts, event handlers (`onclick`), remote images and styles, and `<link>`, `<iframe>`, `<object>` and similar are taken out before it is shown, in HTML decks and in HTML inside Markdown ones. That is tidying, not the safeguard: the frame itself (no access to Cerea, no network) is what keeps a deck contained.

An administrator can set the brand colour, font and logo under
[Administration → Assistant](chat-admin.md#slides), off until set.

### Word and PDF of a document

A Markdown document can be downloaded as a **Word** file or a **PDF**, and everything the document editor can
write comes with it:

| In the document                                  | In Word                                                     | In the PDF                         |
| ------------------------------------------------ | ----------------------------------------------------------- | ---------------------------------- |
| Headings, bold, italic, ~~strikethrough~~, links | the same, as real Word styles                               | the same                           |
| Formulas (`$x^2$`, `$$ ... $$`)                  | **real Word equations** you can edit (not pictures)         | typeset as in the chat (see below) |
| Task lists (`- [ ]`, `- [x]`)                    | Word check boxes you can tick                               | boxes                              |
| Pictures added in the editor                     | embedded pictures                                           | embedded pictures                  |
| Diagrams (a code block in language `mermaid`)    | a **picture** of the diagram, its source as the description | a picture of the diagram           |
| Tables, with bold, links and formulas in cells   | Word tables, alignment kept                                 | the same                           |
| Code, quotes, dividers, nested lists             | Code and Quote styles, a rule, real numbering               | the same; code in colour           |

- **Formulas in Word.** Common LaTeX becomes a Word equation: fractions, powers and indices, roots, sums,
  products and integrals with their limits, limits, Greek letters, brackets, matrices, `cases`, aligned
  equations, `\text`, accents and over- and underlines. A formula Word cannot take is written as its LaTeX
  source, in an equation, and the download says which one.
- **The PDF** is printed from the same rendering the chat shows (formulas, task lists, highlighted code, pictures
  and tables, with page numbers) where an administrator runs the [document converter](office.md) (the stack's
  `office` profile). Without it the PDF is made by the document service: the same content, with formulas drawn as
  pictures (matrices and aligned equations are shown as LaTeX source there).
- **Diagrams** are drawn by the stack's [page renderer](browser.md) (the `fetch` profile), with the Mermaid
  library bundled in Cerea: nothing is fetched from the internet. Where no renderer is deployed, or a diagram
  does not parse, it stays a code block with its source and the export says so. A document takes at most 20
  pictures and diagrams together. A shared document's page shows its diagrams the same way.
- **Pictures** must be in the document itself (pasted or uploaded in the editor, stored with the conversation).
  A link to a picture on the web is refused with a message, because an export never fetches anything from the
  internet.

## File artifacts

A file produced by Python in the [browser sandbox](pyodide.md) (a spreadsheet, a
PDF, a Word document, a chart) is a file artifact. The card under the output
looks like a text artifact's: name, kind and size, with **Download** and **Open
in panel**.

- **Versions follow the name.** When you ask for a change and the assistant writes `report.pdf` again, that is v2 of the same artifact; an identical file adds nothing. Within one reply it is still one version: if the assistant saves `report.pdf` three times while answering, you get one new version with the last one, and if it ends up with the file you started with, no new version at all.
- **A card always opens what it showed.** An older card in the chat opens the version it produced at the time, even after later versions exist; the panel moves you between versions. A card from the middle of a reply opens that reply's version, which is its final state.
- **Deleting older versions** works the same way as for text artifacts (see [Deleting older versions](#deleting-older-versions)); the stored files are freed.
- **Produced files are kept for 30 days** by default (an administrator sets the period, or no expiry, under [Administration → Storage](chat-admin.md#storage)), per user, and survive reloads and
  other devices, so a chart or a document is still there the next day, however the assistant ran the code.

### Images

A **raster image** a run produces (PNG, JPEG, GIF or WebP) is shown **inline**
under its card, without a click. Charts the assistant draws arrive this way, as
`figure-1.png` and so on (or under the name you asked for; see
[Charts](pyodide.md#charts)). **SVG is never shown inline**, because an
SVG can carry script, and neither are formats a browser may not decode; those
keep the click-to-preview and the download.

## Shown by a coding agent

An agent in the [/code panel](agents-panel.md#files-an-agent-shows-you) can show you a
page, deck, document, table, diagram, component, source file, drawing, image or
file it made. It appears as the same card and opens in the same panel, with the
same sandboxed preview (no network, no access to the app). The first time you
open it, Cerea **keeps a copy** (within the limits in [Showing you
results](agents-panel.md#files-an-agent-shows-you)): it then opens with the computer
offline, has versions (one per agent turn, "Agent on" the computer's name in the
history, and **Delete older versions** works), and is listed in the **Artifacts
tab**: under the project of the chat that started the session, or with the chats
that are in no project, naming the computer and the session. A row opens the
session and downloads the copy. Word, Excel and PowerPoint files, PDFs and
images open in the chat's file view (a Word or PowerPoint file is drawn in the
browser; an Excel file is a download card there; Office files cannot be edited here yet). A page's own files
(styles, scripts, images, fonts) in its folder are kept with it, within limits;
the panel lists any it could not load. **Share link…** works on a version you
have a copy of, with the same dialog, audiences, expiry, limits and
[switch](#sharing-an-artifact) as a chat's artifact (ADR 0150). A **Markdown**
or **CSV** copy can be edited with the chat's document editor or table grid and
**written back to the computer** (where the computer allows saving files, on the
newest copy, with the computer online; a file that changed meanwhile is a
conflict, never overwritten); the edit is a version marked **Your edits**, see
[Showing you results](agents-panel.md#files-an-agent-shows-you). The copies go with the session, the computer or
the account, and their share links stop working with them.

## Deleting older versions

!!! info "For everyone"

    You can free the history of an artifact without deleting the chat.

**Delete older versions** (the trash button at the bottom of the artifact panel, on your own chats) deletes every version of this artifact except the current one. It asks first and says how many versions will go; it cannot be undone. Afterwards it reports, for example, _2 versions deleted; 1 kept because they are shared._

- **A version with an active share link is never deleted**, whatever the link's audience: not revoked and not expired. Revoke the link (or let it expire) first if you want that version gone. Only a link's owner can do this, since only the owner of a chat can delete its versions.
- **The numbers do not change.** The remaining versions keep their numbers (the current one may be _v3_ with _v1_ kept because it is shared), and the version arrows step over the deleted ones.
- **Old cards in the chat** that pointed at a deleted version say _This version was deleted_ and offer **Open the current version** instead of breaking.
- **Files:** a file version's stored bytes are freed, unless another version or stored file still uses the same content.
- **Text:** the messages of the chat are not changed (a text artifact is written into them). The deleted version is marked on the chat and no longer shown or counted.

An administrator can also limit how many versions of each artifact the deployment keeps, under [Administration → Storage](chat-admin.md#versions-per-artifact): older versions beyond that number are deleted by the hourly sweep, with the same exception for shared versions. It is off (unlimited) by default.

## The Artifacts panel

![A table artifact open in the side panel next to the chat.](assets/screenshots/chat-artifact-table.webp)

The chat's menu opens the **Artifacts** panel (titled **In this chat**: it holds the files and artifacts, the helpers the assistant started, the agent sessions and Save this chat) in the same side pane the
previews use, so the list sits beside the chat instead of replacing it. It lists
everything this chat produced, in the order it appeared: the text
artifacts, and the files the assistant's code wrote. Each row opens the
artifact in the panel with its versions and preview; each file has its own
**Download**, and the list has a reload button.

The panel is **per chat**: it lists the open chat's files, not other
chats', and files older than the retention period are gone.

Below them, a **Background work** section lists what works on its own for this
chat: its background tasks, the coding-agent sessions it started or prompted,
and its schedules. Each item shows its state and how far it has got.

- A **background task** is long work the assistant started and that keeps going
  after its answer, even if you close the tab. Its state is Working, Needs you
  (it could not use a tool until you allow it), Done, Failed, Interrupted (the
  server restarted while it worked) or Cancelled. **Open** shows what it was
  asked, the steps it took, what it wrote and why it stopped; **Cancel** stops
  it; **Resume** asks the assistant, in the chat, to continue it from where it
  stopped. When a task ends, the chat picks up and tells you what is ready, and
  you get the same notification as for a scheduled run, if you have those on.
- A **coding-agent session** shows the title, the computer and workspace, a
  state (working, needs you, idle, ended, offline), when the chat last prompted
  it, and **Open in /code**. A computer that has been removed shows "Computer
  removed" and no link. Each item's menu offers **Archive** and **Delete**, the
  same operations and confirmation as the session list in
  [/code](agent-delegation.md#starting-agents-from-the-chat); either one takes the item
  out of the section. These rows are built from the chat's own messages, so they
  outlast the 30 days after which the chat stops being picked up for a session.
- A **schedule** of this chat shows whether it is scheduled or paused and when
  it runs next; **Open** goes to the schedules page.

The Artifacts tabs across chats do not list background work.

## The Artifacts tabs

The panel shows one chat. To find something the assistant made in an
older chat, use an **Artifacts** tab:

- a **project's page** has an **Artifacts** tab next to **Chats** and
  **Settings** (`/projects/<id>?tab=artifacts`): what the assistant made in
  your own chats of that project;
- the **Chats** page (`/chats`) has an **Artifacts** tab (`?tab=artifacts`):
  the same for chats that are in no project.

Each row is one artifact, newest first: a small icon with a short label for
what kind it is (DOCX, PDF, XLSX, PPTX, CSV, MD, HTML…), its name, its latest
version and how many versions there are, the chat it came from and when. The
name and the chat open that chat with the artifact in the side panel; the
download button saves the latest version. A box above the list filters by
name, and more rows load as you scroll. Files you attached to a message are
not listed, only what the assistant made: text artifacts, files from its code
and Office documents from the document tools.

The tab lists **only your own chats**, and leaves out archived ones: their
artifacts come back when you unarchive the chat. In a shared project, the artifacts of
a colleague's chats are not listed and not counted. There is nothing to delete
on the tab: an artifact belongs to its chat and goes when you delete the chat
(or after the retention period, for files); to free its history, open it and use
[Delete older versions](#deleting-older-versions).

## Sharing an artifact

!!! info "For everyone"

    You can give anyone a link to one artifact, without sharing the chat.

**Share link…** in the artifact panel's header makes a public link to the
artifact you are looking at. The link shows a **frozen copy of that version**:
later changes in the chat do not appear unless you press **Update to latest
version**. It never includes the chat, the prompt or any other artifact. If you
make a link to a file while the assistant is still working on it, the link follows
that reply's version and ends up showing the finished file; a link to a text
artifact keeps the copy you made it from.

![The Share link dialog: a preview, who can open it, when it expires, and a note on exactly what the link shows.](assets/screenshots/chat-share-dialog.webp)

The dialog shows a preview, and says plainly who will see it: _Anyone with the
link sees exactly this content_, or, for the default audience, _Any signed-in
user of this deployment with the link sees exactly this content_. You choose:

- **Who can open it:** signed-in users of this deployment (the default), or anyone with the link.
- **When it expires:** after 7, 30 or 90 days, or never. Expired links stay listed, and you can set a new period.
- **Copy link.** For safety only a hash of the link is stored, so the link is shown **once**, when you make it. Later the dialog manages it (audience, expiry, **Update to latest version**, **Revoke**) and **Replace link** makes a new link and retires the old one.

**Settings → Shared links** lists your links (artifact, chat or agent and
computer, audience, expiry, views, when made) with **Revoke**. An administrator sees every link and can
revoke any of them, and can switch sharing off for the whole deployment under
[Administration → Storage](chat-admin.md#shared-links). Deleting a chat deletes
its links. A link made from a file the assistant's code produced lasts as long
as that file is kept (see [File artifacts](#file-artifacts)).

**Files an agent showed** share the same way, from the button in the panel on
the agent's page, once Cerea holds a copy of the version you are looking at (a
file only on the computer has no button). The link points at that copy, not at
the computer: it works with the computer offline, and a page is put together
again from the files kept with it (once, when you make or move the link, with a
time limit; a page that cannot be put together is shown as it is, in the same
sandbox). Word, Excel and
PowerPoint files, PDFs and images give the visitor a **Download** page, as a
file from the assistant's code does. **Delete older versions** keeps a version
that has an active link, as in a chat. The link ends when its version is
deleted some other way, including the automatic limit of 20 versions of a file
(the oldest go first, and their links with them), and when the file's copies go
with their session, the computer or your account; a visitor then sees the same
_Not available_ page as for any link that has stopped working. A version
replaced in the same agent turn is followed by its link, as in a chat.
**Update to latest version** moves the link to the copy's newest version. The
administrator's switch governs these links too, and so does the deployment's
coding-agents switch: with agents turned off here, or known to be refused for
you, these links stop opening.

What a visitor sees depends on the kind:

| Kind                               | A visitor gets                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| Markdown, tables, code, files      | a read-only page with the title and a **Download** button                                       |
| HTML, React, slides, diagrams, SVG | the page itself, running in a sandboxed frame with no access to anything of yours or the site's |

Every shared page carries a band the page cannot remove: _Shared from
&lt;this site's address&gt; by &lt;your name&gt;._ Pages are not indexed by search engines,
send no referrer and set no cookies. Views are counted roughly (once per
visitor a day). Sharing is audited (who made, changed, revoked and opened a
link, never the content).

**Where links live** is the operator's choice (`./configure`). **Signed-in links
always use the path on the app's own address** (`/s/<token>`), where your normal
session decides; someone not signed in is sent to sign in and back. **Anyone's
links** use a separate **subdomain** if there is one (the safer shape: public pages
never share an address with the app's cookies) or the same path (shared HTML then
runs on that origin, isolated only by the browser sandbox). Changing a link's
audience gives it a new address, so the old one stops working: the dialog shows
the new one. See [Configuration](configuration.md#artifact-share-links) and the
[deployment kit](deploy-kit.md#artifact-share-links).
