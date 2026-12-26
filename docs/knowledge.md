# Knowledge and projects

!!! info "For everyone"

    Knowledge bases the assistant can search, and projects that group chats around shared material. Administrators: see [Administering the chat](chat-admin.md).

A **knowledge base** is a set of documents Cerea searches while answering. A **project** groups chats
that share instructions and knowledge.

## How search works

For each question Cerea searches by **meaning** and by the **words themselves**, so a rephrased question
still finds a document and an exact string (a clause number, an invoice id, a name) is found too.
Accents are ignored. Only what you may read is searched.

## Knowledge bases

![The Knowledge tab of the Resources page.](assets/screenshots/workspace-knowledge.webp)

Create and fill a base under **Resources → Knowledge**. Upload PDFs, Office documents, e-books or text
files (Markdown, CSV, JSON, plain text). The type is decided from the contents, not the name. Images,
archives and other binary files are refused. A file can be up to **20 MB**.

**Use a base in a chat** with **+ → Knowledge bases** in the message box, or link it to a
[project](#linked-knowledge-bases) so that all its chats search it.

Each file is **read once, at upload**. Open a document to see the text search uses. Indexing is charged
to you.

- A **scanned PDF** comes out empty unless your administrator set up an OCR reader. Check the text. (In
  a chat, scans are handled by [the model](attachments.md#pdfs-and-office-documents).)
- A file that cannot be read says why.
- **Choose the reader** under **Read documents with** (when creating a base, or under **Advanced**). It
  applies to files added from then on. **Re-read with…** reads one document again.
- Your bases are yours. Sharing a base lets others read and search it; **only you can change it**.
- **Search model** (under **Advanced**) is the embedding model. New bases use your administrator's
  default. Changing it reindexes all documents, charged to you, and the base searches as empty until the
  first ones are done.
- If your administrator changes the default, your base is still searched, and its page says it was
  prepared with an older search model. **Reindex** brings it up to date, charged to whoever presses it.
- A shared base on a model you are not granted is skipped, with a message.

## Projects

Click **Projects** in the sidebar, then **New project**. A project's **Settings** is in the `⋯` menu
on its row in the sidebar.
The page has three tabs: **Chats**, **Artifacts** ([what the assistant made](artifacts.md#the-artifacts-tabs))
and **Settings**. **Save changes** saves the text fields; adding files or bases takes effect at once.

![A project's Settings tab: instructions, notes, files, linked knowledge bases, sharing.](assets/screenshots/project-settings.webp)

### What every chat in a project is given

| Item                         | How it reaches the model                |
| ---------------------------- | --------------------------------------- |
| **Instructions**             | in full, every message                  |
| **Project notes**            | in full, every message                  |
| **Pinned files**             | in full, every message                  |
| **Project files** (the rest) | the parts that match your question      |
| **Linked knowledge bases**   | the parts that match your question      |
| **Past chats** (if on)       | searched when you refer to earlier work |

Matching passages are not searched for a bare "ok" or "thanks". **Passages per reply** sets how many
are sent (six by default).

**Web search on by default** sets whether this project's chats search the web; your own setting wins when
it is off. Connectors are chosen per user, not per project.

### Who can change what

|                                         | Members                           | Owner                         |
| --------------------------------------- | --------------------------------- | ----------------------------- |
| Instructions, defaults, sharing, delete | no                                | yes                           |
| Linked knowledge bases                  | no                                | link and unlink               |
| Project files                           | add; pin, unpin, remove their own | any                           |
| Project notes                           | add; edit, delete their own       | any                           |
| Past chats                              | no                                | switch, reindex, search model |

**Deleting a project deletes the chats you started in it**, its notes, files and search index, unless
you tick **Keep the project's chats as regular chats**. Linked bases are kept. Chats other users started
in a shared project go back to their own lists. **Remove from project** returns one chat to
its author's list: yours, or any chat if you own the project.

### Project files

Every project has its own searchable space, **Project files**. Files added there belong to the project
and go with it, and **every member's chats search them**.

- **Pin** a file to send its whole text with every message (a style guide, a call text). Pinned text is
  limited to **100,000 characters** per project; above 50,000 the page warns that messages get slower
  and dearer.
- Add files, not folders: up to **20 MB** each, **200 files** per project.
- A file shows **Preparing**, then **Searchable**. One that cannot be read stays listed with its reason.
  **Retry** tries again.
- The member who added a file and the owner can pin or remove it.
- Under **Advanced**, **Search index** shows the state; the owner can **Reindex** it and pick the
  **Search model**. Reading and indexing are charged to whoever adds the file. A member not granted that
  model cannot add files.

![The Advanced section of a project, opened: the search index and the search model.](assets/screenshots/project-advanced.webp)

**The assistant can add files too,** when you ask: a summary, a decision record, a file from the chat, an
artifact, a web page. A card, **Added to project files**, offers **Open** and **Remove** (there is no
approval card). It never pins a file. Every member can use this.

### The assistant adds to a knowledge base

In a chat that uses a knowledge base of **yours**, the assistant can add to it the same way, when you ask.
A base shared with you is read-only. It cannot create a base. It can add text it writes, a chat file, an
artifact, a web page or a file a connector returned (for example from the
[folders shared by the desktop app](connectors.md)). Upload limits and charges apply, and **Remove** on
the card undoes it. Web pages follow the usual rules: the assistant may only fetch an address you gave
or a search returned.

### Project notes

A short list of notes every member shares (a convention, a decision, where something lives), sent with
every chat of the project. Everyone who can see the project can read and add; the author or the owner can
edit or delete. In a project chat the assistant can add and remove notes too, with an undo.

A note is at most 2,000 characters and a project keeps 100; past 8,000 characters in total the oldest
stop being sent, and the page marks them. **Never keep a password or key in one:** everyone reads it.
Notes work whenever memory is enabled, even if your own [memory](chat-tools.md#memory) is off.

### Linked knowledge bases

The owner can **Link** a base they can read to a project, and every chat in it searches the base.

- Linking **shares nothing**: each member searches only bases they can already read. A member who cannot
  read one gets nothing from it.
- Use a base for material that several projects or users share, or that should outlive the project.

### Searching again from a chat

When the passages it got do not answer, the assistant can **search knowledge** again with other words, or
in a document or base you name. It shows in the chat like any tool call.

### Past chats

With **Search this project's past chats** on (off by default, because it copies what was said into a
searchable store), the assistant can search earlier chats of the project when you refer to them ("which
command did we use last week?"). It shows the title and date of each chat found, links to yours only, and
never returns the current one. Switched off, nothing is deleted, but transcripts are not searched.
**Remove from project** takes a chat out of the index.

### Coding sessions

A project has no coding-agent settings. The assistant picks the computer and workspace from the
conversation, and each session it starts leaves a card with **Follow here** and **Open session**.
See [Delegating work](agent-delegation.md).

## Sharing

Share a base or a project with a user (by email address) or a group (by name).

- **Cerea cannot check the name you type.** A typo looks the same as a colleague who has not signed in
  yet. Check the spelling.
- **A shared project shares its instructions, notes and files, not chats.** Members see only their own
  chats (and how many others there are). With past chats on, the assistant can recall past chats **from
  all members**.
- **A shared project never shares its linked bases.** Each reader needs access to them.

## When a base cannot be searched

A base that cannot be searched never stops an answer: you get one without those passages, with no
warning. If an answer ignores a document you expected, ask again later or tell your administrator.
