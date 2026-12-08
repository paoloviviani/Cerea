# Native documents: the editor (C273)

A `markdown` artifact is a native document: it is shown rendered, edited in place with
Milkdown **Crepe** 7.24.0 (MIT) and never shown as source (no Preview/Code switch, no
"view Markdown", no side by side). Issue #538 (spike #532).

## Where things are

- `src/lib/utils/markdownEditor.ts`: builds the editor (lazy chunk: it is imported on the
  first **Edit**). Crepe with its fixed top bar, selection toolbar, slash menu, math
  (KaTeX) and code highlighting; its `ai` feature is off. `preserveSource: true` keeps every
  block the user did not touch byte for byte. A leading front-matter block is split off
  before the editor sees the text and put back in front of what it writes
  (`splitFrontMatter`). `makeToolbarOperable` names the toolbar and makes it keyboard
  operable (Crepe's buttons act on `pointerdown` only: a keyboard activation, a `click`
  with `detail` 0, is turned into the pointerdown).
- `src/lib/components/chat/ArtifactEditor.svelte`: one editing session (Edit .. Done /
  Cancel), the heartbeat, the lock handling, the save.
- `ArtifactPanel.svelte`: Edit button, no Code tab and "Document" footer for a
  document, `DocumentExportMenu.svelte` (Word, PDF, Make a Word file).
- `src/lib/server/artifactEdits/`: `store.ts` (editors, user versions), `lockTarget.ts`
  (the text-document side of the turn lock), `exportDocument.ts` (the conversion).
- Routes under `src/routes/conversation/[id]/`: `artifact-edit` (`beat`, `save`, `ack`,
  `close`), `artifact-edit/image` (a picture), `artifact-export` (GET download, POST make
  a Word file in the chat).

## Versions

A hand edit is a `user` version (`utils/turnVersions.ts`). It is stored in its own
collection, `artifactEdits` (one row per edit, naming the assistant answer the edited
version belongs to), never on the message: a turn saves the conversation's `messages`
wholesale and would overwrite an edit pushed while it runs. Every loader that builds
artifacts adds them back as `Message.artifactEdits` (`server/artifactEdits/rows.ts`,
`withArtifactEdits`) and `collectArtifacts` folds them into the registry, so cards, the version list, share links, the version prune
and the model's `read` all see it. One editing session is one version: later saves of the
session change it (`ArtifactEdit.session`). A save built on a version that is no longer
the latest is refused (409).

## The turn lock

`server/documents/live/turnLock.ts` is editor-neutral (ADR 0135, amended: turn-based):
the lease, the heartbeat, once per turn and file, parallel tool calls sharing one lock and
the release at the turn's end. A kind of editor is a `LockTarget` (`take`, `renew`,
`release`): Euro-Office (the live document, a forced save, the page reopening in reading)
is the default target; `artifactEdits/lockTarget.ts` is the text-document target. The
`artifact` tool calls `lockForAssistantTurn(call, identifier, artifactLockTarget)` on its
first `read`, `update` or `rewrite` of the turn; `textGeneration` releases every target at
the turn's end.

The text-document lock lives in the `artifactEditors` collection (one row per
conversation and document: the open editors, each with its last heartbeat, and the lock;
rows expire after a day). An editor beats every 1.5 s and learns of the lock from the
answer; it saves, acknowledges and goes read-only; the turn waits for the
acknowledgements (up to `timing.ackWaitMs`). When the lock is gone the editor reopens. If
the turn ran in another window the page first re-fetches the conversation
(`ArtifactPanel.refreshConversation`), so the editor opens on the assistant's result.

## Tables

The table grid (`TableGrid.svelte`, ADR 0136) uses the same protocol with
`src/lib/utils/artifactEditLink.svelte.ts` (`ArtifactEditLink`: heartbeat while an editing
session is open, `save`, `ack`). `ArtifactPanel` gives the grid `onsave(csv, session)`,
`locked` and `onediting`; one `user` version per session (`session` is the grid's own
uuid), the lock saves the grid first (`beforeAssistant`) and the conversation is fetched
again when a turn from another window ends. `EDITABLE_ARTIFACT_TYPES` in `store.ts` lists
the types that can be saved (`markdown`, `table`).

## Pictures

A picture added in the editor is stored with `writeAttachment` (the chat attachment store,
same limits) and the Markdown holds `![alt](cerea-file:<sha256>)` (`utils/documentFiles.ts`),
never a `data:` URL. The page shows it through `/conversation/<id>/output/<sha256>`
(`showFileRefs` for the rendered view, Crepe's `proxyDomURL` in the editor). Exports read
the bytes with `downloadFile(sha256, conversationId, { raw: true })`. The `artifact` tool
guidance tells the model to keep these references when it rewrites a document.

## Tests

- `src/lib/utils/markdownEditor.svelte.test.ts` (client project): the **48-construct round-trip
  fixture** (`src/lib/utils/__fixtures__/documentRoundTrip.json`) comes back byte for byte,
  an edit changes only its block, front matter survives, a stored picture is shown through
  its reference, the toolbar is named and operable from the keyboard.
- `src/lib/server/artifactEdits/artifactEdits.spec.ts`, `documents/live/turnLock.spec.ts`:
  versions and the lock, real Mongo.
- `src/lib/utils/editorLicences.spec.ts`: every package in the editor's dependency closure has
  an OSI-approved licence.
- `tests/native-editor.spec.ts` (e2e, desktop and a phone viewport): edit, versions, lock,
  another window, pictures, Make a Word file, front matter, the table-cell typing case.

## Licences

`@milkdown/crepe` 7.24.0 (pinned exactly) and the packages it adds to the lockfile (the
`@milkdown/*` packages, `prosemirror-*`, `vue` and `@vue/*` (Crepe's components),
`remark-*`, `micromark-*`, `mdast-*`, `unified`, `unist-*`, `clsx`, `lodash-es`,
`@floating-ui/*` and others) are all MIT. KaTeX (MIT), CodeMirror (MIT) and DOMPurify
(MPL-2.0 OR Apache-2.0) were already dependencies. Adding the package needs `npm install
--force` because of an existing peer-dependency conflict in the repository.
