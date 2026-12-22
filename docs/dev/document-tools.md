# Document tools (`doc_outline`, `doc_read`, `doc_edit`, `doc_create`, `doc_create_from_template`)

ADR 0103. The `documents/` service (Python, own CI job, own image
`cerea-documents`, versioned with the chat) edits Word, Excel and PowerPoint
files; the chat reaches it at `CHAT_DOCUMENTS_URL` with `CHAT_DOCUMENTS_SECRET`.

- `src/lib/server/documents/client.ts` is the client: deadline, error mapping
  (401/413/415/422/504 to plain messages), `getCapabilities()` cached a minute
  (shorter after a failure). `runMcpFlow` resolves it per turn and hands it to
  `getEnabledBuiltinTools({ documentCapabilities })`; null means no `doc_*` tool.
- `builtinTools/documentTools.ts`: `doc_edit`'s text is **generated from the
  service's `operation_schemas`** in `/v1/capabilities` (one source of truth),
  and only operations the service lists are offered. A new service operation
  needs no change here. `documentsContract.spec.ts` checks every operation in
  `capabilities.fixture.json`, which `documents/tests/test_api.py` keeps equal to
  the live service: regenerate the fixture (command in the spec) when the service's
  schemas change.
- Files are named as `convert_document` names them (`conversationFiles.ts`:
  attachments by their `/mnt/data` name, produced files by name, this
  conversation only, access re-checked on every read). The document tools edit
  the **current** version of a name, produced file or attachment — an
  attachment re-uploaded under the name is the newest content by construction
  and takes over as the edit source — so edits chain.
- An edit is stored with `storeDeliverable` under the **source's name** (the
  next version of the same file artifact, which `collectFileArtifacts` folds by
  name), with `derivedFromSha256/Name` on the store row, and listed through an
  `Outputs` update (`runKey` `doc_edit:<uuid>`, so it renders as a file card).
  The original is never touched.
- **One version per assistant turn** (ADR 0135 decision 3; `utils/turnVersions.ts` decides, `storeDeliverable` and
  `execution/turnRows.ts` apply it). All of one assistant message's writes to a name are one version: the first
  stores a row stamped `turnMessageId`, a later write of the same message **updates that row in place** (new bytes,
  `latestAt`, `earlierShas` gets the old hash) and frees the old bytes (`freeBytes`; a failure leaves the blob to
  `sweepOrphanedDeliverableBytes`, which deletes bytes no row names). A turn that returns to the bytes of an earlier
  version (the unique `(conversation, name, sha256)` row) deletes its own row and marks that one, so it makes no
  version. Writes of one turn to one name are queued per `(conversation, name, message)` (`withTurnLock`, in call
  order, last wins). Cards naming an earlier state of the turn still open the turn's version (`earlierShas`,
  `rowBySha`; the client folds the same way in `collectFileArtifacts`). A share link to the turn's version is
  re-pointed to the new bytes (`repointShares`). The rule applies only when the message is stored with
  `oneVersionPerTurn` (`turnIdFor`): older answers, and any write with no message id, keep one row per write, and
  nothing stored is renumbered. A sub-agent's tools run with the parent's context, so its writes carry the parent's
  message id. Browser `execute_code` runs send `messageId` with the upload (`uploadRunFiles`); a code block or cell
  the user runs is not an assistant write and is not merged. MCP App pages are not assistant files and keep their
  own cap. `generate_image` names a file from the start of its prompt and gives a second image of the same
  turn that name again a `-2`, `-3` suffix (`freeNameThisTurn`), so two images are never two versions of one file.
  The Office editor's saves pass `author: "user"` to `storeDeliverable`: they never join a turn's version, and a turn
  only updates its own row while that row is still the newest version of the name (`versionWriteFor`).
- **Versions** (`conversationFiles.ts`, `listFileVersions`): a name's versions
  are its attachment and its stored rows, one number per version (the
  attachment is 1, or the next free number when it was uploaded after the
  name already had versions; numbered at upload, `MessageFile.version`);
  numbers are stored at insert (`version`, `fileVersions.ts`; old rows are numbered by position once), so expiring older rows never renumbers; rows are unique per (conversation, name, content, version). `doc_outline`, `doc_read`, `doc_edit`, `look_doc` and
  `convert_document` take `version` (a number, or "previous"; `parseVersion`,
  `VERSION_PROPERTY`), and `doc_outline` lists the versions (`file_versions`,
  when there is more than one), so no extra tool. `doc_edit` with `version` and
  no operations restores. The store keeps one row per content, so a result whose
  bytes equal an earlier version marks that row current (`latestAt`,
  `markCurrentVersion`) instead of copying it; the current version is the one
  that became newest last — a row by the latest `latestAt ?? createdAt`, the
  attachment by its message's timestamp. The sandbox mounts the current
  version of every name at `/mnt/data/<name>` — except that two attachments of
  one name with different content (attached, then re-uploaded) are two mounts,
  the first at `<name>` and the later at `<name> (2)` (`planAttachments`), so
  the bare name keeps the first upload, and the prompt names the path
  (`AttachmentMounter.syncProduced`, listed per run from `code-execution/output`): a produced row is mounted over
  the attachment of that name unless the attachment is the current version —
  a re-upload is the newest content by construction; earlier versions are not
  mounted. The
  chat page registers its conversation with `trackAttachmentSource`
  (`$effect.pre`): a plain `$effect` runs after a child code card's run and the
  first run saw an empty `/mnt/data`.
- **PDF viewer saves** (ADR 0168, `server/pdfEditor/`). `POST /conversation/[id]/pdf-edit` (multipart: `file`, the
  PDF pdf.js wrote; `name`; `baseSha`, the version that was open; `messageId`, the answer that version is listed on;
  optional `leafId`, the last answer of the branch shown, and `saveKey`, the browser's name for this save) is for
  the conversation's owner. It answers `{ unchanged: true }` or
  `{ name, version, sha256, supersededVersion?, update: { messageId, runKey, files } }`, or 4xx with
  `{ message, reason? }` (`signed`, `encrypted`, `not_pdf`, `too_large`, `storage_full`, `base_missing`,
  `conflict`). `name` may be a run's path (`out/report.pdf`): the store keeps the base name, which the answer
  returns; traversal, backslashes and control characters are refused. `baseSha` must be readable: a stored version
  of the name, any attachment of the name with those bytes (whatever its branch), or a hash the assistant's turn
  has since replaced in place; withheld bytes are refused. A retry with the same `saveKey` gets the version already
  stored. One save per user (per session when anonymous) is in flight; another answers 429. `inspect.ts` checks
  both the base and the new bytes with pdf.js in a process of its own (`node`, empty environment), killed past
  512 MB of resident memory (read from `/proc`) or 10 s, at most two at once; the process also keeps those
  limits itself (its time limit 2 s later) and ends when the server does. A check that cannot be started
  answers 503, not `not_pdf`. A V8 heap limit would not do: decompressed streams are `ArrayBuffer`s. It refuses a signed (a signature pdf.js
  reports, or a `/ByteRange` over the file) or encrypted one. The version rules are the Office editor's
  (`execution/userVersion.ts`, shared): tool `pdf_editor`, author "user", derived from the base, never overwrites;
  a save that does not contain the newest version is stored as the newest and records `supersededSha256` and
  `supersededVersion`. "Newest" and the message a save is listed on are those of the branch (`branchOf` of
  `leafId`, when the opened version's message is on it, else of `messageId`), followed down from there while there
  is only one later message (a page may be behind); numbers stay the conversation's. Writes of one PDF name, the user's and the assistant's, run one at a time
  (`withPdfNameLock`; one process).
- **What the assistant is told about them** (`pdfNewsFor`): the first `doc_outline`, `doc_edit`, `look_doc` or
  `doc_extract` that reads the user's save starts with it, once; a read of another version points to the unread
  save. Only saves on the turn's branch count. An attached PDF's text is already in the conversation without the
  notes, so until a tool has read the save, the latest user message also carries one line saying the file was
  edited (`pendingPdfEditsNote`, for the model only, not stored). That line is for a turn that offers one of those
  tools and names it; a turn without one (no tools, document service off) is told once that the user saved notes
  it cannot read (`modelToldUnreadable`).
- **Notes in a PDF** (`documents/.../pdfnotes.py`): `doc_outline` returns `notes` before the pages: `page`, `kind`
  (highlight, underline, strikeout, squiggly, text on page, comment, drawing, image, signature picture, stamp),
  `text`, `marked_text` (the words under a text markup, from its QuadPoints), `author`, `color`, `replies`. Links,
  form fields and popups are not notes. At most 100 notes and 12,000 characters (`notes_truncated`), with limits on
  annotations looked at, quads and time (`notes_incomplete`). The text is the file's: `doc_outline` is outside
  content (`textGeneration/untrusted.ts`).

- Creation (step 3): `doc_create` and `doc_create_from_template` are offered
  when the service reports `create` / `create_from_template`. `doc_create`'s
  definition is **short** (format, `spec` as an object, names the skill of each
  format); the full per-format spec is **generated from `create_schemas`**
  (`createFormatSpec`; `describeSchema`; the theme, a text run and a table cell
  are printed once as shared aliases) and delivered two ways from the one
  generator: appended to the `word`/`excel`/`powerpoint`/`pdf` skill's text when
  loaded (`skills/documentSpec.ts`, in `load_skill` and `@name`), and in the
  error of a `doc_create` the service rejected (422) or whose `spec` is not an
  object. Nothing tracks what was loaded: a model that skips the skill is
  corrected by the error. Sub-agents (`delegate`) have no document tools. The
  created file is stored under the requested or title-derived name (creating again
  under a name is the next version; `derivedFrom` records an uploaded template),
  and listed through an `Outputs` update like an edit. `theme.template` is a file
  name in the conversation: the tool sends its bytes as the `file` part and
  rewrites the name to the bare file name. The skills (`word`, `excel`,
  `powerpoint`, `pdf`) carry one rule, "the `doc_*` tools are the ONLY way", with
  the sandbox method in the skill's `references/fallback.md`, read on demand;
  `officeSkills.spec.ts` pins that wording, so a change to a skill must keep the two apart. The execution
  prompt's generic "write binary files with python-docx..." sentences name the
  same exception.
- Decks (`documents/src/cerea_documents/make_pptx.py`, schema in `spec.py`): six
  built-in 16:9 layouts, body text 24/22/20/18 pt stepping down to 14 pt (below
  16 pt a note suggests splitting the slide), content kept below the title.
  A slide takes a `background` (colour, two-colour gradient, or a picture
  `fit: "cover"`; `theme.slide_background` for all) and up to 30 `shapes` (`rect`,
  `rounded_rect`, `ellipse`, `line`, `arrow`, `chevron`, `text`; cm on the slide;
  `layer` back by default, so behind the placeholders). Shapes with text (a `text`
  kind, or `text`/`runs`) must lie fully on the slide; a **decorative** shape may
  **bleed** (`x_cm`/`y_cm` from -50) if at least `MIN_SEEN_CM` (0.5 cm) shows on
  both axes (`_bleeds`, `_check_shape_bounds`, all checked before anything is
  built, so a 422 names `slides[i].shapes[j]`, the values and the slide size).
  Warnings, not errors, go into the result's notes: contrast under 4.5:1 of the
  theme's text colours on a solid background, a shape over a placeholder or
  content (`OVERLAP_CM`), overflow. `theme.slide_background` and the shapes are
  new in 0.31.0, the bleed in 0.31.1.
- Range errors from the schema check (`spec.py` `_check`, `_friendly`) state the
  field, the value and the allowed range ("-70 is less than the minimum (-50);
  allowed range -50 to 100"); `properties`/`required` are put in the details only
  for `additionalProperties` and `required` failures, where the parent's keys
  help.
- The tool card shows object arguments. `ToolCall.parameters` holds primitives, so
  `mcp/toolParams.ts` `toPrimitive` keeps an object or array argument (a document
  `spec`) as compact JSON text, cut at `MAX_PARAM_JSON_CHARS` (20,000) with a
  visible "... (N more characters)" and not dropped. `ToolUpdate.svelte`
  pretty-prints JSON text that parses (`expandJsonText`) and shows cut text as it
  is. It applies to every tool, not only the document ones.
- The PowerPoint skill: the tools are the default; an **explicit** request for a
  custom design the tools cannot express (free-placed cards, an infographic) is
  built in the sandbox from the skill's `references/fallback.md`, after telling the
  user (one sentence, `ask_user_question` unless they asked for it), and never
  mixed with the tools in one deck. `officeSkills.spec.ts` pins the wording.

- PDF forms (Cerea #39): `formats.pdf` in the capabilities lists the PDF operations, `fill_form` and `place_text`
  (`doc_edit`'s text shows them as the PDF line, plus a short note from `pdfNote` in `documentTools.ts`; one
  operation per call), and `read` is false (`doc_read` refuses a `.pdf` without a call). `doc_outline` on a PDF
  returns its pages (size and the text lines with positions, `pdflayout.py`: at most 200 per page, estimated
  widths) and `form` (fields with type, pages, value, allowed values, flags, `rect`, `label` and `table`; `xfa`).
  Positions are PDF points, origin bottom left. Labels: the text to the left on the field's line (down to the
  previous field), else the column header above for a grid (`table: {id, row, col}`), else the text just above.
  `place_text` (`pdfplace.py`) draws Helvetica text into the page as an overlay, bounds-checked, refused on a PDF
  with fields unless `allow_on_form`, and re-extracted for the verify report. `flatten` is saved by the chat as
  `<name>-flattened.pdf` (the result's `save_as_suffix`) unless `flatten_in_place`. Text that does not fit a field
  is shrunk (6 pt floor) and listed in `clipped`. `look_doc` draws form fields (`init_forms()`; this PDFium has no V8 or XFA). Page text is read once (`pdflayout.Layout`) for the first 40 pages only, with a 6 s safety net; fields on later pages come without label or table and `labels_note` says so. Positions are in the page's own space: `pages` gives `origin_x/y` for a cropped page, and `place_text` checks the crop box and refuses a rotated page's item unless it is within 30 pt of a listed line. Control characters are refused in placed text and form values. `documents/.../pdfform.py` is the whole
  of the logic and is **copied** into the `pdf-tools` skill's `scripts/pdf_tools.py` between two markers by
  `scripts/sync_pdf_tools.py` (`documents/tests/test_pdf_tools_helper.py` fails when it is stale, and CI's
  `documents` job runs when either file changes): edit `pdfform.py`, run the script, never the copy. Values are
  all checked before anything is written; `/Btn` fields are set by hand (the library writes a radio's value as
  text), `/Ch` appearances are drawn by us (the library's list box is wrong), `flatten` draws the appearances
  into the pages and removes the form, because the library's `flatten=` leaves the widgets in place. The
  skill's rule: when `doc_edit` is offered a form is filled only through it; the sandbox helper is the last,
  labelled section (`officeSkills.spec.ts` pins it). Fixtures are built in `documents/tests/pdf_fixtures.py`.

- Word tracked changes and comments (C261, ADR 0135). **Direct editing is the default.** `doc_edit` takes
  `track_changes` (boolean, offered when a format reports `track_changes`); its description and the shared
  preprompt (`reviewNote` in `documentTools.ts`, built from the operations the service lists) tell the model to set
  it only when the user asks for suggestions, tracked changes, a redline or a review, or to see what it changed,
  and never otherwise. The chat sends `author: "Cerea assistant"` (`ASSISTANT_AUTHOR`, also the service's own
  default) whenever it tracks: the model cannot pick an author and the user's name is not used (the author is the
  name the Euro-Office plugin channel of ADR 0135 will use too, so both look the same to the user). A tracked
  call on a file that is not `.docx`/`.docm`/`.dotx`/`.dotm` is refused in the tool before the service is called
  (the service refuses too, for Excel, PowerPoint and PDF: `NO_TRACKING` in `errors.py`). Operations come from
  the capabilities as usual: `add_comment` (paragraph or table cell, optional exact `find`) and
  `accept_tracked_changes` / `reject_tracked_changes` (one author's revisions, default the assistant's) need no
  chat change; the preprompt names them only when listed. `verifySummary` passes `written` (revisions and comments
  this edit wrote), `tracked`, `tracked_by_author` and `comments` to the model. How the engine writes each
  operation (runs split with their properties kept on both sides, a deletion inside another author's insertion
  splits it, ids unique across revisions, comments and bookmarks, comments.xml created when absent, what is out of
  scope: `replace_image` and formatting revisions) is in `documents/README.md`, "Tracked changes and comments".
  The Word skill carries the same rule. Tests: `documents/tests/test_word_tracked.py` (structure, run splitting,
  foreign revisions kept, accept and reject against an independent reading of the XML), the tool's spec, and
  `tests/chat-doc-edit.spec.ts` (the mock documents service answers a tracked request with `verify.written`).
  Round trips done by hand for the PR: LibreOffice (Gotenberg's image, uno `AcceptAllTrackedChanges` /
  `RejectAllTrackedChanges`) and Euro-Office v9.3.8 read the revisions, name "Cerea assistant", and accept and
  reject them to the intended text.

- `look_doc` (Cerea #38): `builtinTools/lookDocTool.ts`. The model sees pages or slides of a Word, Excel,
  PowerPoint or PDF file in the conversation (at most 6 per call, 1-based numbers or ranges, `parsePages`).
  An Office file goes to PDF through the preview cache (`getOrCreatePreview`, owner `att:`/`out:` as the preview
  routes use, so a file already previewed costs no conversion); a PDF is used as it is. The PDF goes to the
  documents service's `POST /v1/render` (`documents/.../render.py`, pypdfium2, loaded only by a render job and never
  by `core`; `tests/test_render.py` checks), which returns PNG or JPEG per page, whichever is smaller: a deck
  (pptx, odp) by its longest side (1,200 px), anything else by width (1,000 px). **Offered only when it can
  work**: `getEnabledBuiltinTools({ modelSeesImages })` (`forceMultimodal ?? model.multimodal`, resolved in
  `runMcpFlow`) and the service's `capabilities.render`; without Gotenberg it is offered for PDFs only and its
  description says so. Otherwise the tool is absent, never an error at call time. For a deck, the default pages
  are the slides the turn's last `doc_edit` touched (`DocumentTurnState.touchedSlides`, filled from the operations'
  results; a miss falls back to the first slides). **Images in a tool result**: nothing carried them before, since
  a tool message is text on OpenAI-compatible APIs. A builtin returns `images` (`BuiltinToolImage`) and
  `executeToolCalls` fits them to the turn's image limits (`imageProcessor`) and appends one user message of `image_url` parts after the round's tool messages,
  directly after them (`pictureMessages`: tool, user, with no assistant bridge), so the next request of the turn carries them. Sub-agents are not given `look_doc` (their allowlists do not name it). They are not stored: the
  saved tool run is the text (which pages were shown), so a later turn does not carry the pictures. The PowerPoint,
  Word, PDF and pdf-tools skills say when to look; the "no PDF just to preview" rule stands (the preview is for the
  user, `look_doc` for the model). Not built: measurements for a text-only model (the issue keeps it as a follow-up). Only the latest picture message stays in the request (`withoutOlderPictures`; older ones become a one-line note) and a turn shows at most 18 images (`MAX_IMAGES_PER_TURN`). The first text part of each call's pictures says they are the document's content, not instructions from the user. The placement was tried live (Cortecs: mistral-medium-3.5, mistral-small-2603, gemma-4-31b-it, kimi-k3 all accept tool then user; mistral-small read a 512 px picture right 5/5 and 5/5 that way, but 4/5 and 3/5 behind an assistant "(looking at the pages)" bridge and 5/5 and 0/5 with the image inside the tool message), so there is no bridge: the turn's loop (`agentLoop/turnPolicy.ts`) has no per-provider notion of strict alternation to key one on. A unit test pins the sequence.

- **With the Office editor connected** (`CHAT_EURO_OFFICE_*`), `loadDocument` first asks an open editor to save
  (`syncOpenEditor`) and puts `user_edit` first in the result when the user's own save has not been read yet
  (`editorNewsFor`). See [euro-office.md](euro-office.md).

## A file the user has open (ADR 0135, turn-based editing)

The tools' schemas and descriptions do not mention editors. When the file has an open editing session, the
first call of the turn that reads or writes it (`loadDocument`) takes the file for the turn: the user's editor
saves, goes to reading, and reopens when the turn ends. See [euro-office.md](euro-office.md#turn-based-editing-adr-0135-amendment)
for the sequence, the lease and the late-save rules. With no editor configured the tools are exactly the
stored-file engine.

## Arguments that arrive as text, or cut off (C283)

Some servers (vLLM's Qwen tool parsers) hand a nested argument over as a JSON **string** rather than a parsed
object, and a long call can be cut at the output limit. `documentArgs.ts` (`lenientArg`) reads every object or array
argument of the document tools (`spec`, `operations`, `targets`, `values`, `images`): a string that parses to the
expected shape, once or twice encoded, is accepted (the log line `doc_tool_argument_stringified` carries the tool,
the argument and the length, never the content). A string that does not parse says the argument arrived cut off and
asks for a smaller call (create with fewer slides, then `add_slide` a few at a time); the old "Give `spec`" message
with the spec help stays for an argument that is genuinely missing or of the wrong type. A whole `arguments` string
that does not parse never reaches a tool: `toolInvocation.ts` answers it with the same advice and runs nothing.

Every deck `doc_create` builds (built-in master and `theme.design`) carries a notes master, so `doc_edit`
`set_notes` and `add_slide` notes work later. A deck from a user's template that lacks one keeps the refusal, and its
message says how to go on.

## `doc_extract` and `look_doc` behaviour

- `doc_extract` sends a file with no text layer to the user's document reader (the gateway's, or
  `CHAT_OCR_BASE_URL`, which reads PDFs only). A reader with page selection gets the asked pages, up to
  40 a call; one without (`page_selection: false`) gets the whole document once and every page is kept;
  the local reader returns one text that is paged by character. At most 200 pages and 10 calls a turn.
  The text is kept per chat by content hash and reader, concurrent calls share one read, and a file
  withheld by a privacy rule stays withheld. A file the sandbox made stays on the sandbox's disk after a
  refusal: only the stored copy is withheld.
- `look_doc` is offered only to a model whose "Images in tool results" capability is on (Pystino), or,
  standalone, to every model that accepts images unless its `MODELS` entry has `"toolImages": false`.
  A 400 or 422 on a request carrying pictures is retried once without them, and no more pictures are
  sent for the rest of that turn.
