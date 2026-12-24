# Projects and knowledge bases

The knowledge pipeline is **ours**: bases, documents, chunks,
vectors, sharing and reindexing live in this application — Mongo for the
things a person names, and a chat-owned Postgres (`CHAT_PG_URL`, pgvector) for
the passages and vectors. The gateway kept only the two inference services the
pipeline consumes: `POST /v1/embeddings` (catalogue-managed, metered to the
acting user's token) and `POST /v1/ocr` for reading documents. The web
interface calls `/api/v3/knowledge-bases` (`public-api-knowledge.md`); the older
`/api/v2/gateway/vector_stores/…` and `/files` paths are still served
in-process by `src/lib/server/knowledge/`, behind the forwarder and its
allowlist. Projects are **ours**
because a project groups _conversations_, and those live in Mongo.

Document reader choice (C97): the admin sets only the default
(`knowledgeConfig.extractorModel`); a base carries `VectorStore.readerModel`
and a user `Settings.documentReader` (own route `api/v2/user/document-reader`).
The list is `readerModelsFor` (`knowledge/readers.ts`: `/v1/models?include=ocr`
as given); a choice is validated at save (400) and re-checked at use in
`extractDocument`'s `chosenReader` (fallback to the default with a
`document_reader_fallback` log). `rereadDocument` re-extracts a file document
from its GridFS original through the background queue (`IngestOptions.reread`).

`src/lib/server/projects.ts` and `src/lib/server/knowledge/` are the whole of
it. Read the header of `src/lib/types/Project.ts` first; the parts that will
bite:

- **Postgres refuses a 24-hex ObjectId as `uuid`, and a pgvector type
  modifier cannot be a bind parameter.** `toUuid`/`fromUuid` (`db.ts`) are
  the boundary — pad to 32 hex, format; read back by taking the first 24. The
  search SQL formats the width into the cast (`::halfvec(N)`) because
  `::halfvec($1)` is a prepare-time _syntax_ error — an int from a checked
  range, never caller input. Ranking runs in half precision through partial
  expression indexes on `dimensions` (384…3072); storage stays full precision
  in an untyped `vector` column, because a fixed width would make changing
  the embedding model a schema change instead of a reindex.
- **Sharing is decided against the viewer's own identity** — their email and
  the groups `GET /v1/me` reports for _their_ token. Nothing asks the gateway
  who is in a group, because a bearer token cannot ask and a route that could
  would let a chat client enumerate the directory. The cost is that a share
  names a principal that may not exist: a typo and a colleague who has not
  signed in yet are indistinguishable.
- **A shared project shares instructions, notes and files, not chats.**
  The conversations list returns only the caller's own, plus `othersCount`
  (never other members' titles or ids); conversations open for their author
  only. With past-chat indexing on, the assistant can recall chats from all
  members. The project page says so.
- **Sharing a project shares its files, and no linked base.** Retrieval from a
  linked base runs with the reader's own identity, so they see passages only
  from bases they could already read; the project's own space is read as its
  owner for every member (see "Naming" below).
- **Retrieval never fails a turn.** Every error is logged
  (`project_retrieval_degraded`, `project_memory_index_failed`) and swallowed:
  a base being unavailable is a reason for a worse answer, not for none.
- **Indexing past chats is idempotent by handle.** The transcript is stored
  under `source_ref = chat:conversation:<id>`, which _replaces_ rather than
  appends — otherwise a ten-turn thread leaves ten overlapping copies and
  every search returns all of them.
- The memory base is the project's **own space**: an ordinary `vectorStores`
  row, listed apart on the Knowledge screen (never attachable, never deleted
  from there: `deleteStore` refuses with 409), shown under "Project search
  indexes".

## Search: dense + keyword, fused by rank (C277, #571)

`knowledge/service.ts` `search()` runs two lists per base and fuses them
(`knowledge/hybrid.ts`; switch `CHAT_KNOWLEDGE_HYBRID`, on unless `false`):

- **Dense**: the pgvector HNSW cosine query, unchanged (`dimensions` filter,
  `min_score` is a floor on this list's cosine).
- **Keyword**: `knowledge_chunks.tsv`, a generated STORED
  `to_tsvector('simple', knowledge_fold(text))` with a GIN index
  (`ensureKeywordIndex`, `db.ts`, idempotent, under an advisory lock; adding the
  column rewrites the table once, which is also the backfill). `simple`, no
  stemming: Italian and English share a deployment and a stemmer for one mangles
  the other; the keyword side is for exact strings, paraphrase is the dense side.
  `knowledge_fold` is an IMMUTABLE wrapper over `unaccent` (the identity where the
  extension cannot be created: accent-sensitive, logged
  `knowledge_unaccent_unavailable`). The query (`lexicalQuery`) is the question's
  terms, stop words of both languages dropped, each quoted and joined by `or`
  into `websearch_to_tsquery`, ranked by `ts_rank_cd`. No terms left: dense only.
- **Fusion**: Reciprocal Rank Fusion, `sum 1/(60 + rank)`, N = 4x the limit
  (30..200) per list. Orphans (no Mongo row) and the `excludeSourceRefPrefix`
  documents leave **before** fusion so they cannot take a rank. Both lists run
  against the one base `reachableStore` returned for the caller, so scope and
  permissions are those of dense search.
- **`score`** in a hit is the fused RRF score (about 0.008 to 0.033, rank-based,
  so `retrieve` can still sort across bases); with the switch off it is the
  cosine as before. `match` says `vector`, `keyword` or `both`. Logs
  (`knowledge_search_hybrid`, debug) carry ids, ranks and scores, never text.
- **A base whose model the reader cannot use** (409 from the embedding step)
  still answers from the keyword list: the reader may read the base, and the
  words need no embedding. Its hits are `match: "keyword"`. No keyword terms: the
  409 stands.

The function is the entry for later iterative tools (search / outline / read):
they call `search()` with a narrower query and the same rules.

## Naming: the UI's words, and the code's (ADR 0137)

The UI says **Project files**, **Project notes**, **Linked knowledge bases**
and **Past chats**; the code kept older names. The map:

| UI                                                                    | Code                                                                                                                                                             |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the project's searchable space ("Project files" and the search index) | the "memory base": `Project.memoryBaseId`, `memoryBases.ts`, `memoryCaller`, `createMemoryBase`, `ensureProjectSpace`, the `/past-chats` routes (the index card) |
| a project file                                                        | a `KnowledgeDocument` with `projectFile` set (`types/VectorStore.ts`); `server/projectFiles.ts`; the `/documents` routes                                         |
| pinned file                                                           | `projectFile.pinned`; `buildPinnedFilesBlock`                                                                                                                    |
| Project notes                                                         | `ProjectMemory`, `projectMemories`, `memory/service.ts`, the `/memory` routes                                                                                    |
| Linked knowledge bases                                                | `Project.knowledgeBaseIds`                                                                                                                                       |
| a past chat                                                           | a `KnowledgeDocument` with `sourceRef` `chat:conversation:<id>` and no `projectFile`                                                                             |
| (retired) context documents                                           | `ProjectDocument`, `projectDocuments`, `server/projectDocuments.ts` (legacy, read only by the migration)                                                         |

**The space.** One base per project, made by `ensureProjectSpace` the first time
a file is added, a chat is indexed or the migration runs, owned by the project's
owner, claimed conditionally on the project (two callers end with one). It is
read and written as its owner for every member (`memoryCaller`); a base some
member made before the base belonged to the project yields no writer, and a
fresh one replaces it. Its name and description are rewritten the first time
(`"… — project files"`) so nobody reads "safe to empty" over a base that holds
files. It is searched whenever it holds a file (`projectContext`), and the
per-turn search always leaves the transcripts out (`search`'s
`excludeSourceRefPrefix`; never from a request body). Past chats are a tool,
`search_past_chats` (ADR 0139): `searchPastChats` keeps only the transcripts
(`onlySourceRefPrefix`) minus the current chat (`excludeSourceRefs`), read as the
owner like the rest of the space, and offered when the switch is on. Linked bases never include it
(`withoutMemoryBases`).

**A project file's id** is its `KnowledgeDocument._id`, stable for its life, and
its extracted text stays on the row (`text`): both are what later tools (an
outline, reading a whole file, the assistant's add/replace/list) address, and
need no migration. Rows carry `projectFile: { addedByUserId, origin, pinned,
bytes, sha, mime }` (`origin` is `upload`, `assistant` for a later tool, or
`migrated`).

## The project page, and what a project puts in a prompt

`components/projects/ProjectPage.svelte` is two tabs of one page, addressed like
the workspace panel: **Conversations** (the default — the strip with the count
and New chat, then the list of the project's chats) and **Settings**
(`?tab=settings` — everything that configures the project). A query change never
remounts the page, so the loaded project and unsaved edits survive a switch;
`/projects/new` has no tab bar, since everything it makes is settings.

The Settings tab's sections follow the order `projectContext`
(`server/projects.ts`) builds the prompt — the one function that assembles
project context, and the order is part of its contract (`projectContext.spec.ts`
asserts it):

1. standing instructions (in full);
2. pinned project files (in full);
3. project notes (in full);
4. project files, the unpinned ones and the pinned too (searched, as the owner);
5. linked knowledge bases (searched, as the reader);
6. past chats (not injected: `search_past_chats`, on demand, when the switch is on).

The page draws the first and the notes under "Read in full", and the searched
ones (files, linked bases) under "Searched when relevant"; the
element ids keep their old numbers (`project-level-2` is the files, `-3` the
notes). Pinned files and notes re-check that the person running the turn can
still see the project (`projectForMember`): they are what members write into
each other's prompts. 4, 5 and 6 share one retrieval budget and are rendered as
three blocks. Saving: the text fields and options share one Save; actions (link
a base, add or pin a file, remove a chat) happen at once, because unsaved link
state is how a base looks linked when it is not.

**Project files** (`server/projectFiles.ts`, `ProjectFilesSection`): a file is a
knowledge document of the space, through the pipeline's own path (`storeUpload`:
the 20 MB cap and the sniffing, then `ingestQueue.start`: the pipeline's reader,
failure reasons and embedding). The upload answers with the row (`pending`);
reading and embedding finish behind it and the page polls the list while any
file is pending. The original is a file of the chat's own store owned by the
project's owner (the identity a re-read or retry runs as). The reading and the
embeddings are billed to the member who adds it (their token, as past chats
are); a member not granted a model the owner chose for the index cannot add (409,
`mayEmbedInto`). Quota: 200 rows (any state), 20 MB each, fixed
(`PROJECT_FILES_MAX_COUNT`, `PROJECT_FILE_MAX_MB` in `types/Memory.ts`), shown on
the page. A second copy of a file is refused by its hash. Files only: no
`webkitdirectory`, and `readDrop` refuses a dropped directory.

**Pinning** (`setFilePinned`, `PATCH /documents/<id>`) is a flag on the row. The
budget is the old context documents' (`PROJECT_DOCUMENTS_MAX_CHARS` 100,000,
warning at 50,000) and is enforced where the cost is known, at the pin: a file
whose text is not read yet is a 409, one that would tip the total over is a 413,
and a re-check after the write closes the race between two pins. The text sent
is the row's `text`, so pinning needs no second store or extraction, and a file
whose embedding failed (text read, `failed` with the reason) can still be
pinned. `buildPinnedFilesBlock` reads the pinned rows and, for a project not
migrated yet, the legacy rows too.

**Who may touch a file**: everyone who can see the project adds; the uploader
(`projectFile.addedByUserId`; for an assistant-written file, the member whose
chat it was written in) and the project's owner pin, retry and remove
(`mayManageFile`), others get 403. Notes follow the same rule (`canManage` on the
view; `memory/[noteId]`). Removal goes through `deleteDocument` as the owner:
`deleteDerived` clears the passages, the stored original and the row.
Project delete drops the whole space; erasure runs through the registered
`vectorStores`/`knowledgeDocuments` entries (a merge moves
`projectFile.addedByUserId` to the surviving account; files a member added to
somebody else's project outlive an erasure and read "deleted user").

**The assistant writes project files and knowledge-base files** (`builtinTools/knowledgeFilesTool.ts`:
`add_knowledge_file`, `replace_knowledge_file`, `list_knowledge_files`; issue #551, ADR 0137 step 6, generalised by
issue #606 and the ADR's amendment of 2026-12-12). One tool family, two kinds of place, chosen by an optional
`knowledge_base` (the schema's `enum` is the writable bases' names; omit it for the project's files; required with no
project). The `Dest` interface in the tool file is the seam.

_Project files_ go through `addProjectFile`, the page's own path, so the reader, the 200 x 20 MB quota, the hash
duplicate refusal (`DuplicateProjectFileError`), `ensureProjectSpace` and the billing to the member's token are shared;
`projectFile.origin: "assistant"` and `conversationId` mark the row and `addedByUserId` is the member whose chat it
was, so removal (`mayManageFile`), erasure and the merge need no new rule. The file is **never pinned**. Offered by
`projectForFiles` (member re-checked each turn, `CHAT_KNOWLEDGE_ENABLED` on).

_Knowledge bases_ (`knowledge/assistantFiles.ts`): only a base attached to the chat (`Conversation.knowledgeBaseIds`) or
linked to its project (`Project.knowledgeBaseIds`, while the person is still a member) that the person **owns**
(`knowledgeWriteTargets`; a base changes only for its owner, so a shared base is `readOnly` and refused by name; the
project's own space and unattached bases are nowhere in the lists; nothing is created). `knowledgeWriteFor` resolves
them for the tool list and the same resolver runs again at every call, so a detach or a given-away base stops writes
at once. The write is the page's upload path: `storeUpload` (type sniffing, 20 MB) then `attachFile` (reader check,
`ingestQueue`, billed to the owner's token); a twin of the same bytes comes back as `DuplicateKnowledgeFileError`.
`KnowledgeDocument.assistantAdded` marks the row (the owner, the chat) and is how `replace` knows a file is the
assistant's own; the removal rule is the base's own (`deleteDocument`, owner only), which is also the member whose chat
it was. `attachFile` starts ingestion through `ingestQueue.start` so a test can stand in for the pipeline.

_Sources_, exactly one per call: `text`; `from_file` (`findConversationFile`: attachments and files tools or code made);
`from_artifact` (`latestArtifactAsFile` in `artifactTool.ts`, the tool's own history plus this turn's blocks; the latest
non-deleted version under its natural extension: markdown `.md`, table `.csv`, html `.html`...); `from_url`
(`fetchForStorage.ts`: `fetchPage`, the same backend, SSRF guard, 10 MB cap and content-type handling as `web_fetch`; a
document is stored as the file, a page as its readable text in Markdown headed by title and `Source:` address; a
consent wall is refused). `from_url` is offered only where `web_fetch` is, and obeys its gate: the address must be in
the turn's `allowedFetchUrls` (user-supplied, returned by search, or already read by `web_fetch`), or the
`toolApprovalPolicy` is `always-allow`, or `web_fetch` holds a grant for the conversation. Otherwise the tool refuses and
tells the model to read it with `web_fetch` first, which raises the ordinary approval card (the approval is not
re-implemented; a parked add call would need its own resume path). Fetched content is stored, never returned to the
model, and the tool preprompt says never to follow it.

The tool waits (up to `settleWait.timeoutMs`) for the row to leave `pending`, so it can say what happened: a file with
no readable text is removed and reported; one read but not indexed (no search model) is kept and the model is told it is
not searchable (in a base it shows as failed, for its owner to retry); a slow one is kept and reported as still being
read. `replace` stores the new row first (for a project the old one does not count against the quota), removes the old
one only once the new one is in, carries a member's pin over when it fits, and leaves the old one untouched when the new
one cannot be read or, being unsearchable, would take the place of a searchable one. It touches only an
assistant-written file the person may remove. No approval card, as for notes: the write is a transcript card
(`MemoryCard`, the `file_added` / `file_replaced` actions of the memory update, with `scope: "knowledge_base"`,
`knowledgeBaseId`/`knowledgeBaseName` and `source`) with Remove (`DELETE /api/v3/projects/<id>/files/<doc>` for a project,
`DELETE /api/v3/knowledge-bases/<id>/documents/<doc>` for a base). Iterative search over the space (grep, outline,
read a whole file) is deferred by the ADR's amendment and not built here.

**Migration** (`projectFilesMigration.ts`, the `projectFilesIntoSpace` routine at
boot, and `migrateProjectDocuments` from the files route, a no-op when there is
nothing to move): each legacy `projectDocuments` row becomes a pinned file of
the space under the handle `legacy-document:<row id>` (unique per space, so a
rerun or a crash between the two steps neither duplicates nor loses it): the
extracted text kept, a copy of the original kept as the document's file, the
uploader and date kept, `indexDeferred` set; only then are the legacy row and its
`project:<id>` entries deleted. A document that could not be read stays a failed
file with its reason and original. Embeddings wait for a token
(`indexDeferred`, started by `kickDeferredIndexing` when a member opens the files
list; a boot does not fail them as interrupted). A project mid-migration still
answers: the pinned block reads the legacy rows that have no migrated copy yet.
The log names projects and documents, never text or file names. The legacy
collection, its erasure roster entry and the orphan sweep's `project:<id>` key
shape stay until a later release drops them.

**Removing a chat from a project** (`DELETE /api/v2/projects/<id>/conversations/<cid>`)
is exactly what project delete does to each chat: clear `projectId`, then
`deleteDerived` its transcript from the project's memory base. The chat's author
or the project's owner may.

**Moving a chat in, between and out** is one operation, `PATCH
/api/v2/conversations/<id>` with `{ projectId: string | null }`
(`server/conversationProject.ts`; the DELETE above delegates to the same
detach). Into a project or between projects: the chat's author only, who must
also have access to the target (404 otherwise, like every project route). Out:
the author or the owner of the project the chat is in. Leaving a project calls
`deleteDerived`; entering one calls `indexConversation` with the whole existing
thread (it is whole-thread and idempotent by handle, so there is no per-message
backfill), not awaited. Instructions, files and notes are read from
`projectId` every turn, so they apply from the next message. The UI shares
`useMoveConversation` (sidebar store, Projects tree, toast) between the row
menu, the picker (`MoveToProjectModal`), the sidebar drag (`chatDrag`) and the
project page's `MoveMenu`.

## Attaching a document to a message

A PDF or an Office file is bytes no model reads. `POST /v1/ocr` in the gateway
turns one into markdown, and `src/lib/server/files/extractDocument.ts` calls
it. The two things to know:

- **Extraction happens once, at upload**, and the text is stored beside the
  file as its own GridFS entry, named by `MessageFile.extracted`. That is a
  **billing** decision, not a caching one: `/v1/ocr` is priced per page, so
  re-extracting per turn charges for the same twelve-page PDF on every question
  about it. `scripts/test_attachments_live.py` asserts the count from the
  gateway's ledger, which is the only place that can tell the two apart.
- **A document with no readable text is not dropped.** `preprocessMessages`
  puts a sentence saying so in its place, because an attachment silently
  omitted makes the assistant answer as though nothing was attached while the
  person watching sees their file in the transcript.

Which model extracts is the Knowledge screen's choice, else `CHAT_OCR_MODEL`,
else the first `kind: ocr` model the caller may use. **A deployment with no
gateway at all skips that chain**: `CHAT_OCR_BASE_URL` (with
`CHAT_OCR_API_KEY` and a required `CHAT_OCR_MODEL`) makes extraction post to
`{base}/ocr` directly, which works because Pystino, Mistral and Cortecs serve
one shape. Set, it overrides the gateway path rather than falling
back to it, reads PDFs only, and caps a document at 10 MB (attachments may be larger) — the base64 body of
a 20 MB PDF is ~27 MB and no vendor's limit for it is known. Unset, nothing
about the above changes. The deployment's own
extractor is not a special case — it is an ordinary model row on the gateway
whose provider is the local extractor service, and it shows up in the
catalogue like any other reader. There is no value that means "extract
nothing": one existed, and a deployment that held it read no documents while
being told it would. A model embedding wider than the store indexes (halfvec
stops at 4000) is MRL-truncated to the largest width the schema covers, and
the base's recorded width is what every later embed — search included — asks
for.

Two things found only by running `scripts/test_projects_live.py`, both worth
knowing before touching the model picker or writing another live check:

- **The model catalogue is global.** `src/lib/server/models.ts` builds it once
  at startup with the deployment's own key, so every account sees the same
  list. What it means is that this list cannot hide a model the way the
  gateway's per-caller `/v1/models` does. Per-user filtering would mean the
  catalogue stops being module state.
- **A turn is a multipart post**, with the JSON in a `data` field, needing an
  `Origin` header past the CSRF guard, and a first user message still needs
  its parent id — the create puts a system message at the conversation's root
  and `addChildren` refuses to guess. A JSON body there is a 500 from undici
  before any of this app's code runs.
