# Knowledge and projects

!!! info "For everyone"

    Knowledge bases the assistant can search and projects that group chats; the last section is for operators.

A **knowledge base** is a set of documents Cerea can search while answering.
You upload files to it, Cerea extracts their text, splits it into passages and
indexes them, and the model is given the passages relevant to each question. A
**project** groups chats that share standing instructions and
knowledge.

## How search works

For each question Cerea runs two searches over the same passages and combines
them. One compares **meaning**, so a question phrased differently from the
document still finds it. The other matches the **words themselves**, so an
exact string (a clause number, an invoice id, a name, a figure) is found even
when it says nothing about meaning. Accents are ignored and Italian and English
are matched the same way. The two rankings are merged, favouring passages both
put near the top, and the best few go to the model. Who may read what does not
change: only bases you can read are searched.

## Knowledge bases

![The Knowledge tab of the Resources page.](assets/screenshots/workspace-knowledge.webp)

Create and fill a base from the **Resources** page, under **Knowledge**
(`/resources?tab=kb`). Upload PDFs, Office documents or text files. Each is
**read once, at upload**, and you can open a document to see the text that
search actually uses.

**Accepted files:** PDF, Word, Excel, PowerPoint, OpenDocument, e-books, and
text files (Markdown, CSV, JSON, plain text). The type is decided from the
file's contents, not its name or the browser's guess, so a text file with a
wrong extension is still accepted. Images, archives and other binary files are
refused with a message saying so (HTTP 415); a file stored before this check
that is not text fails its own document with the same reason.

- A **scanned PDF** (pictures of pages, with no selectable text) comes out empty unless your administrator has chosen an OCR model. Open the document to check: if its text is empty, ask them.
  In a **chat**, a scan is also handled by the model: see [Attachments](chat.md#attachments).
- A file that **cannot be read** says why, in the same words to you and to the assistant: no reader is configured for that format, the reader refused the file (and what it said), the reader could not be reached, or the file holds no text. Only a PDF with no text layer is called a scan.
- Your bases are **yours to own and to share**. Sharing a base lets somebody
  read and search it; **only you can change it** (add or remove documents,
  re-read, retry, reindex, share, delete). There is no "editor" role.
- **You choose the embedding model for each base.** A new base follows the
  administrator's default, shown as "Default (name)". The selector lists the
  embedding models you can use; with only one it is plain text. On an existing
  base, picking another asks first ("Changing the embedder reindexes all N
  documents"), then reindexes with the new model, billed to you. Only the owner
  can change it; other members see the model's name. A base on a model you chose
  never counts as "older" when the administrator moves the default. A base
  shared with you may use a model you are not granted: it is skipped in search
  with "This knowledge base uses <model>, which isn't available to you."
- **A reindex runs in the background.** The base shows its documents as
  indexing, and a second Reindex is refused until the first finishes. The old
  passages are removed when it starts, so the base searches as empty until the
  first documents are re-embedded; a document that fails on the new model stays
  out of search rather than being answered from the old vectors.
- **After an administrator changes the default embedding model**, your bases keep working on the old one and show that they are on an older model. **Reindex** brings a base up to date; it is billed to whoever presses it. The same holds after a change to the embedding **passage prefix** (see [Embedding prefixes](chat-admin.md#embedding-prefixes)).

Indexing is billed to the user indexing, like any other call.

## Projects

A project is a way of organising **chats**. It has **a page of its
own**: the sidebar's **Projects** `+` opens `/projects/new` to create one, and a
project row's `⋯` menu has **Project settings**, which opens `/projects/<id>`
(and **Delete**). The page is one scroll of sections, each editable where it
stands; the text fields and options share one **Save changes**, and everything
that is an action (linking a base, adding a file, removing a chat) happens
at once.

### What every chat in a project is given

Six things, always in this order. The first three are sent **in full on every
message**; the last three are **searched**, so only what matches your question
arrives. The page lists them at the top, in this order:

1. **Standing instructions**: prepended to the system prompt of every
   chat in the project (in full).
2. **Pinned project files**: the files you pin (in full; see [Project files](#project-files)).
3. **Project notes**: the project's shared notes (in full; see [Project notes](#project-notes)).
4. **Project files**, the others, searched on every turn (up to
   the project's retrieval limit, six passages by default, shared with the next two).
5. **Linked knowledge bases**, searched on every turn, as the reader.
6. **Past chats**: the project's own earlier chats, searched, when you
   turn that on (see [Past chats](#past-chats)).

The page also holds the project's **name and description**, its **chats** (each
with a link, **Remove from project** and, for your own chats, **Delete**), an
**Artifacts** tab with what the assistant made in your own chats of the project
(see [The Artifacts tabs](artifacts.md#the-artifacts-tabs)),
**sharing** and the **defaults for
new chats**: web search on or off; when the project leaves it unset, your own
web search setting applies. A project no longer picks the [connectors](connectors.md) new
chats start with: that setting is retired, and connectors are switched on and
off for you in Resources → Connectors.

**Who can change what.** Everyone who can see the project can **add** to what it
knows (files and notes) and can change or remove **what they added**. The owner
decides **how it answers** (instructions, defaults, linked knowledge bases,
sharing, delete) and can remove anything.

|                                         | Members                              | Owner                            |
| --------------------------------------- | ------------------------------------ | -------------------------------- |
| Instructions, defaults, sharing, delete | no                                   | yes                              |
| Linked knowledge bases                  | no                                   | link and unlink                  |
| Project files                           | add; pin, unpin and remove their own | add; pin, unpin and remove any   |
| Project notes                           | add; edit and delete their own       | add; edit and delete any         |
| Past chats                              | none (written by the project)        | switch, reindex, embedding model |

**Deleting a project deletes its chats** (the ones you started, with everything
a deleted chat leaves behind), its notes, its files and its search index (the
project's own space, which holds the files' passages and, when on, its past
chats). Tick **Keep the project's chats as regular chats** in the
confirmation to move your chats back to your ordinary list instead. Linked
knowledge bases are their own resources with their own owner, so
they are kept. In a shared project, chats other users started are never
deleted: they go back to those users' own lists.

**Remove from project** does the same for one chat: the chat returns to your
ordinary list and its transcript leaves the project's past-chats memory. You can
remove a chat you started; the project's owner can remove any. **Delete** in the
same menu deletes one of your own chats for good, after the same confirmation
the sidebar's menu shows.

### Project files

Every project has one **searchable space of its own**: **Project files**. Add
files to it and every chat in the project can **search** them, by the parts
that match the question, like a knowledge base. **Files added here belong to the
project**: every member's chats search them, and they go when the project goes.

- **Pin a file** to send its **whole text with every message** instead (like a
  chat [attachment](chat.md#attachments)), for the few things the assistant
  should always have in front of it: a call text, a style guide, a contract.
  **Unpin** returns it to search only. Pinned text counts against a budget of
  **100,000 characters** per project; a bar shows the total, the page warns past
  **50,000** that large context makes every message slower and more expensive,
  and a pin that would pass 100,000 is **refused** (unpin something first).
- **Files, not folders.** Add individual files (several at once is fine); a
  dropped folder is refused. Text files (`.txt`, `.md`, `.csv`, `.json`…) and
  documents (PDF, Word, Excel, PowerPoint, OpenDocument, EPUB), up to
  **20 MB** each, and at most **200 files** per project. The limits are fixed
  and shown on the page.
- **Read once, at upload**, by the same reader as a knowledge base's files, with
  the same failure reasons. A file shows **Preparing** while it is read and
  indexed, then **Searchable**. A file that cannot be read **stays listed with
  its reason** and adds nothing; one that was read but could not be indexed can
  still be pinned. **Retry** reads or indexes it again.
- **Who can pin and remove.** The person who added a file (or, for a file the
  assistant wrote, the member whose chat it was written in) and the project's
  owner. Each file shows who added it.
- **Whose they are.** The files are read for every member **as the project**,
  not as the member: sharing a project shares the files in it (this is the one
  place where a project shares documents), and a member who leaves a project
  stops searching them. Linked knowledge bases are different: see below.
- **The search index.** The files' passages live in the project's own space,
  which is made the first time something is added to it. Under the files, the
  page shows its state (**Searchable**, **Preparing**, **Failed**); the owner can
  **Reindex** it, **Retry** what failed and pick the **embedding model** (one for
  the whole project). The reading and the embeddings are billed to the member
  who adds the file. If the owner chose a model a member is not granted, that
  member cannot add files (the page says so) and does not search it.
- **The assistant can add files too.** In a project chat, ask it to keep something in the project (a
  summary, a decision record, a reference text, or a file from the chat) and it adds a project file with
  `add_project_file`: read by the same reader, within the same limits and with the same refusal of a second
  copy as a file you add here. It is **indexed and searched** like any other, and the assistant **never pins**
  one (pinning is yours, on this page). It updates a file it added earlier with `replace_project_file` (never
  a member's upload, and only one you may remove), and sees the project's files, their size, who added them
  and the room left with `list_project_files`. It adds only when you ask or agree, and tells you the file's
  name and that every member of the project will find it in answers. The chat shows a card, **Added to
  project files**, with the file's name, **Open** and **Remove**; the list here says "added by the assistant
  in your chat" (or in the member's), with a link to the chat for that member. There is no approval card, as
  for project notes, and every member of the project can use the tools, where knowledge is on. A member who
  adds a file this way is the one who is billed for reading it and may remove it, with the owner. Short facts
  belong in [project notes](#project-notes) instead.
- **Deleting** a file removes the stored original, its text and its passages.
  Erasing a user's account deletes the files in projects they own, with the
  project; files they added to other users' projects stay, and show "deleted user".

### Project notes

A project also keeps a short **list of notes**, its **Project notes**, that every member shares — a
convention, a decision and its reason, where something lives — and that goes
into every chat **in that project** and nowhere else. It is the
[personal memory](chat.md#memory) list, moved from a user to a project, and
it is on whenever the deployment has memory on (`CHAT_MEMORY_ENABLED`); your
own opt-in for personal memory does not apply, because the notes are not about
you.

- **Everyone who can see the project can read and add notes**: the
  owner and everyone it is shared with. A note's **author** and the project's
  **owner** can edit or delete it. Each note shows who wrote it, its
  date and, if the assistant wrote it, the chat it came from.
- **The assistant can write them too.** In a project chat it is offered
  `remember_for_project` and `forget_for_project` as well as `remember` and
  `forget`, and the change shows in the transcript with an undo.
- **Limits.** A note is at most 2,000 characters and a project keeps 100. The
  prompt block has a budget of 8,000 characters; past it the **oldest** notes
  stop being sent, and the Project notes section marks which.
- **Deleting a project deletes its notes.** Erasing a user's account deletes
  the notes in projects they own, with the project; notes they wrote in other
  users' projects stay, and show their author as "deleted user".
- A note is read by everyone in the project and goes into everyone's prompt, so
  never keep a password, key or token in one.

### Linked knowledge bases

A **knowledge base** you own can be **linked** to a project, and every chat in
the project then searches it. **Linked knowledge bases are owned elsewhere**:
linking shares nothing, and only the base's owner adds to it.

- **Only the project's owner links and unlinks**, at any time, not only when
  the project is created: search the list under **Linked knowledge bases** and
  press **Link**. A base the owner cannot read is refused. To make a base, use
  the link to the Resources page's Knowledge tab.
- **Each reader searches only the bases they can already read.** Sharing a
  project does not share its linked bases: a member who cannot read one simply
  gets nothing from it, and the page marks it as one they can no longer read.
- Use a linked base for what a project's own files are not for: a reference
  library several projects and several users read, material that must outlive
  the project, a library for plain chats outside any project, or a base on its
  own embedding model.

### Past chats

A project can search its own earlier chats. With **Search this project's
own past chats** on, finished exchanges in the project are indexed into
the project's space, next to its files, so later chats can draw on
earlier ones. It is **off by default**, because it copies what was said into a
searchable store, and that is a decision worth making rather than discovering.

- Each chat is kept once: as it grows, its copy in the space is replaced, never duplicated.
- With the switch off, transcripts already indexed are **not searched**, while
  the files still are; nothing is deleted.
- The search index card under **Project files** shows the state of the space
  (indexed, indexing, failed or not indexed). The project's owner can
  **Reindex** it, or **Retry** what failed; a failure says why in plain words. The
  owner can also pick the index's embedding model there, with the same
  confirmation as on a base. In a shared project, a member who is not granted the
  model you chose does not add their chats to the index, and cannot search it.
  The chat is skipped, and the index does not show as failed.
- Past chats are one kind of document in the space, so they cannot be removed
  one by one from the files list; **Remove from project** on a chat takes its
  transcript out.

This is a different thing from [personal memory](chat.md#memory), a short list
of facts about you that goes into every chat, and from the project's
[notes](#project-notes) above, a short list of shared notes sent in full.

### Agent workspace

If coding agents are on for you and you have paired a computer, the project's
**Settings** tab has an **Agent workspace** card: the computer and workspace the
coding sessions started from this project's chats run on, and a permission word
(Plan, Ask or Allow; Ask by default). Sessions the chat starts use that word;
a session that already exists keeps its own. It has its own **Save** and
**Remove**, apart from the page's Save changes.

It is **yours alone**. A computer belongs to one user, so in a shared project
each member sets their own target, and nobody sees anyone else's. With no
computer paired the card says so and points to the Agents panel. In a chat, each
session the assistant starts or prompts leaves a card in the chat with
its live state (working, needs you, idle, failed, offline) and an **Open in
/code** link.

## Sharing

You can share a **base** or a **project** with a user (by email address) or a
group (by name).

- **Cerea can't check the name you type.** It can't look up who exists or who is in a group, so a typo in an address and a colleague who hasn't signed in yet look the same. The share list shows what you typed, not who it reached. Check the spelling.
- **A shared project shares its instructions, notes and files, not its chats.**
  Members see only their own chats in it (plus a count of other members'
  chats), and a chat opens for its author only. With past-chat memory on, the
  assistant can recall past chats from all members. The project page says so.
- **A shared project shares the files added to it, and none of its linked
  knowledge bases.** The project's files are shared on purpose: everything
  added to a project belongs to it. Retrieval from a linked base runs with the
  _reader's_ own identity on every turn, so a reader sees passages only from
  bases they could already read. A project is never a way to publish somebody
  else's base without sharing it.

## When a base cannot be searched

**A base that can't be searched never stops an answer.** If the search service is down, you still get an answer, without those passages and without a warning. If an answer ignores a document you expected it to use, ask again later or tell your administrator.

## For operators

|                  |                                                                                                                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Switch           | `CHAT_KNOWLEDGE_ENABLED`: on unless set to `false`; `false` hides the Knowledge tab and the project and composer affordances                                                                  |
| Hybrid search    | `CHAT_KNOWLEDGE_HYBRID`: on unless set to `false`; `false` searches by meaning alone and does not create the keyword index                                                                    |
| Passage store    | PostgreSQL with pgvector, as `CHAT_PG_URL`. the deploy kit creates this database on the stack's Postgres. Use **pgvector 0.8.2 or later** (0.8.2 fixed CVE-2026-3172 in parallel HNSW builds) |
| Embeddings       | an embedding model in the gateway's catalogue (`POST /v1/embeddings`), the default is chosen on the Knowledge screen by an administrator; each base can use another the user chooses          |
| Document reading | the gateway's extraction endpoint (`POST /v1/ocr`). The stack's own extractor runs locally, so documents do not leave the deployment unless an operator configures an external OCR model      |

**Who chooses the reader.** The administrator sets only the **default reader**
(Knowledge screen, or fix a default with `CHAT_OCR_MODEL`). The list of readers
is the gateway's OCR models you may use, shown as the gateway lists them: the
built-in extractor's engines and any remote OCR model alike.

- **Each knowledge base** has a **Read documents with** choice, on the create
  form and in the base's settings, starting as the default. Changing it applies
  to files added from then on; documents already read keep their text.
- **Each user** has a default reader for **chat uploads** in their settings
  (Application), starting as the administrator's default.
- **Re-read with…** on a file document in a base reads the stored original again
  with a reader you pick, then re-embeds that document. It runs in the
  background like any indexing, with the same document states and errors.
  Owner only; not offered for pasted text or plain-text files,
  which are never extracted. A base being reindexed, or a document still being
  indexed, answers 409.
- **Past chats** are text and are never extracted, so they have no reader
  choice.

A saved choice must be one you may use, or the save is refused (400). If a
reader stops being available to you later (a revoked grant, a removed model),
reading falls back to the default reader and logs
`document_reader_fallback`; the upload is not failed.

**Which reader takes which file.** The chosen reader is for **PDFs and
images**: an upstream OCR model such as Mistral's reads page pictures. Every
other format (Word, Excel, PowerPoint, OpenDocument, e-books) goes to a
**local reader** (a gateway model flagged `local`: the chosen one when it is
local, otherwise the deployment's default local reader), and is never sent to an
upstream OCR model. With no local reader, an Office file fails with "No reader
for Word documents is configured" rather than being sent somewhere that cannot
read it.

If you restrict a reader model to a group, users outside it cannot choose it,
and their PDFs fall back to the local reader when there is one, and are stored
without text when there is not.
A legacy binary Office file saved under a `.docx` name (it sniffs as a
compound file, not a zip) is sent to the local reader as `application/msword`;
the reader looks at the bytes and either reads it or refuses with its own
reason, which is shown. A deployment with `CHAT_OCR_BASE_URL` and no gateway
reads PDFs only, with no choice to offer.

Changing the default reader needs no reason; one sent by an older client is
still recorded in the change history.

Bases, documents and sharing records live in the chat's MongoDB; passages and
vectors live in PostgreSQL. Back up both (see the [deploy kit](deploy-kit.md) README). The
variables are on [Configuration](configuration.md).

Limits: there is no reranking step yet; ranking runs in half precision over
indexed widths from 384 to 3072 dimensions, and a model embedding wider than
the store indexes is truncated to the largest width it covers (see below). Model weights
for document conversion are not bundled: whatever the extraction endpoint runs
is the operator's choice, under its own licence.

### Wide embedding models

A model whose vectors are wider than the store indexes (for example
`qwen3-embedding-8b` at 4096 dimensions, against a ceiling of 3072) is cut down
to the store's width. The request asks the provider for that width first
(`dimensions`); some providers, Cortecs among them, ignore it and answer at the
native width. For a **Matryoshka (MRL) model**, whose leading components are
trained to work as a shorter embedding, Cerea then truncates each vector itself
and rescales it to unit length. Documents and search queries go through the same
step, so they stay in one space. The model's native width, the width used and
the fact that the provider ignored the request are logged once per base.

Only models known to be MRL-trained are cut: Qwen3 Embedding, OpenAI
`text-embedding-3-small` and `-large`, Nomic Embed Text v1.5 and v2, Jina
Embeddings v3 and v4, mxbai-embed-large, and Snowflake Arctic Embed L v2. Cutting
any other model would give meaningless vectors, so its documents fail with a
message naming the width, and the fix is to pick another embedding model.
