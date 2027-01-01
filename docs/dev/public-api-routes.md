# Routes and their place in the public API

Every route gets a step of the public API (ADR 0169, section 13) or a place outside it
(section 14). `routeTable.spec.ts` fails when a route file and this table disagree.

- **Route:** the directory under `src/routes`; `/` is the root.
- **Methods:** the handlers it exports (`any`: only `fallback`). `load` is a `+page.server.ts`
  (`load actions` when it also takes a form), `layout load` a `+layout.server.ts`. `stream` sends
  events as they happen.
- **Place:** `0` done, `1` to `4` the step that gives the route's job to `/api/v3`,
  `outside: <why>` stays as it is, `removed: <why>` can be deleted.

**†** after what a route is for: the web interface no longer calls it. It stays for pages open during
an upgrade, scripts and tests.

A route with a step is removed once the web interface and the other programs that call it use
`/api/v3`.

## Placed by judgement

The ADR does not settle these.

| What                                                                       | Place   | Why                                                                 |
| -------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------- |
| Web sign-in, sign-out, client metadata, admin token                        | outside | The app signs in through these pages in the system browser.         |
| `/api/user`                                                                | removed | `me` answers the same; the release sign-in check still calls it.    |
| `/api/v2/models/old`                                                       | removed | It only answers an empty list.                                      |
| `/api/v2/user`                                                             | 0       | `me` covers it; the browser extension still calls it.               |
| `feature-flags`, `public-config`, root layout                              | 1       | `me` has the features, but the web needs more to move.              |
| Billing accounts, default document reader                                  | 1       | They are settings.                                                  |
| Schedule grant                                                             | 3       | It belongs to schedules.                                            |
| Browsing approvals                                                         | 1       | Approvals are step 1; the choice of browser is step 2.              |
| Code run in the page                                                       | 1       | The web sends messages through `/api/v3`.                           |
| Withheld download, fetch a URL                                             | 1       | Part of a chat's files.                                             |
| File previews, Office editor, MCP app diagnostics                          | 4       | They go with drawn previews, documents and MCP apps.                |
| Experiment dashboard status                                                | 4       | An extra of a reply, not needed to chat.                            |
| Slides and table export, slide logo                                        | 4       | Export and drawn previews.                                          |
| Agent artifacts                                                            | 4       | "Artifacts and their edits", though agents are step 3.              |
| Connectors of agents and their sessions, auto-approval, approval model log | 3       | They only act on agents and need a recent sign-in.                  |
| Connector sign-in redirects, and the page an app's sign-in ends on         | outside | An authorization server sends the browser to a registered address.  |
| Extension configuration                                                    | outside | The extension is updated apart from the server, like galopin.       |
| Restore a built-in skill                                                   | outside | Administration, though not under `/admin`.                          |
| The gateway forwarder                                                      | 4       | Its knowledge paths are product features; the forwarding stays out. |
| Prompt of a reply                                                          | outside | Debug information.                                                  |
| Health, metrics, manifest, preview pictures, redirects                     | outside | Not features of the product.                                        |

## Missing

What an app needs by sections 7 to 12 that no route offers today.

| Need                                                               | Section | Step   |
| ------------------------------------------------------------------ | ------- | ------ |
| Cursor pages and `problem+json` errors on the areas of these steps | 10      | 2 to 4 |

## Sockets

WebSocket upgrades are not route files, so the check does not cover them.

- `/api/v2/code/machine`: the machine link. Outside: galopin.
- `/api/v2/code/browser`: the browser extension's pipe. Outside: browser extension.
- `/api/v2/code/terminal`: a terminal. Step 3. The web interface uses it only when the new
  address cannot be opened, for one release.
- `/api/v3/terminals/connect`: the same for apps and the web
  ([public-api-terminals.md](public-api-terminals.md)). Step 3.
- `/api/transcribe/live`: live dictation. Step 1 ([what it needs for an app](app-live-dictation.md)).

## Routes

### Public API

| Route                                                                    | Methods               | For                                         | Place |
| ------------------------------------------------------------------------ | --------------------- | ------------------------------------------- | ----- |
| `/api/v3/discovery`                                                      | GET                   | versions and sign-in addresses              | 0     |
| `/api/v3/auth/token`                                                     | POST                  | exchange a code, refresh                    | 0     |
| `/api/v3/auth/revoke`                                                    | POST                  | an app ends its sign-in                     | 0     |
| `/app-sign-in`                                                           | load actions          | the page where a user allows an app         | 0     |
| `/api/v3/me`                                                             | GET                   | user, version, limits, features, web pages  | 0     |
| `/api/v3/openapi.json`                                                   | GET                   | the contract                                | 0     |
| `/api/v3/[...path]`                                                      | any                   | unknown v3 paths                            | 0     |
| `/api/v3/artifacts`                                                      | GET                   | artifacts of chats and agents               | 0     |
| `/api/v3/conversations/[id]/artifacts/content`                           | GET                   | download a text artifact                    | 0     |
| `/api/v3/conversations/[id]/artifacts/older-versions`                    | DELETE                | delete older versions                       | 0     |
| `/api/v3/agents/artifacts`                                               | GET POST              | copies of an agent's files                  | 0     |
| `/api/v3/agents/artifacts/[id]/versions/[versionId]/content`             | GET                   | download one version                        | 0     |
| `/api/v3/agents/artifacts/[id]/versions`                                 | POST                  | write an edit back to the computer          | 0     |
| `/api/v3/agents/artifacts/[id]/older-versions`                           | DELETE                | delete older versions                       | 0     |
| `/api/v3/conversations/[id]/mcp-apps/[appId]/content`                    | GET                   | an MCP app's page                           | 0     |
| `/api/v3/conversations/[id]/mcp-apps/calls`                              | POST                  | tool call from an MCP app                   | 0     |
| `/api/v3/conversations/[id]/mcp-apps/reports`                            | POST                  | report that an app page failed              | 0     |
| `/api/v3/trackio`                                                        | GET                   | is an experiment dashboard up               | 0     |
| `/api/v3/conversations/[id]/messages`                                    | GET POST              | a chat's messages; send, edit, retry        | 1     |
| `/api/v3/conversations/[id]/messages/[messageId]/stop`                   | POST                  | stop one reply                              | 1     |
| `/api/v3/conversations/[id]/messages/[messageId]/wake`                   | POST                  | end a waiting reply's timer now             | 1     |
| `/api/v3/conversations/[id]/messages/[messageId]/events`                 | GET, stream           | follow a reply                              | 1     |
| `/api/v3/conversations/[id]/messages/[messageId]/tool-updates`           | GET                   | one reply's tool results, whole             | 1     |
| `/api/v3/conversations/[id]/code-runs/[executionId]`                     | POST                  | an app's answer to a code run               | 1     |
| `/api/v3/conversations/[id]/code-runs/[executionId]/paused`              | POST                  | the app running code went away              | 1     |
| `/api/v3/conversations/[id]/files`                                       | GET                   | a chat's files and versions                 | 1     |
| `/api/v3/conversations/[id]/files/[fileId]`                              | GET                   | one file of a chat                          | 1     |
| `/api/v3/conversations/[id]/files/[fileId]/versions/[versionId]/content` | GET                   | a version's bytes or thumbnail              | 1     |
| `/api/v3/uploads`                                                        | POST                  | start an upload (tus)                       | 1     |
| `/api/v3/uploads/[id]`                                                   | GET HEAD PATCH DELETE | state, offset, bytes, removal               | 1     |
| `/api/v3/uploads/[id]/content`                                           | GET                   | a finished upload's bytes                   | 1     |
| `/api/v3/models`                                                         | GET                   | models the user may choose; one with `?id=` | 1     |
| `/api/v3/custom-models`                                                  | GET POST              | list, create                                | 1     |
| `/api/v3/custom-models/[id]`                                             | GET PATCH DELETE      | read, change, delete                        | 1     |
| `/api/v3/settings`                                                       | GET PATCH             | the user's settings, changed field by field | 1     |
| `/api/v3/billing-accounts`                                               | GET                   | accounts the user may bill                  | 1     |
| `/api/v3/document-readers`                                               | GET                   | readers for uploaded documents              | 1     |
| `/api/v3/transcriptions`                                                 | POST                  | dictation                                   | 1     |
| `/api/v3/connectors`                                                     | GET POST PATCH DELETE | connectors: list, switch, add, change       | 1     |
| `/api/v3/connectors/detail`                                              | GET                   | one connector's settings                    | 2     |
| `/api/v3/connectors/check`                                               | POST                  | list a connector's tools again              | 2     |
| `/api/v3/connectors/sign-in`                                             | POST                  | start a connector's sign-in                 | 2     |
| `/api/v3/connectors/sign-out`                                            | POST                  | drop the user's sign-in or key              | 2     |
| `/api/v3/connectors/key`                                                 | PUT                   | the user's own key                          | 2     |
| `/api/v3/computers`                                                      | GET PATCH DELETE      | the user's computers: list, change, remove  | 2     |
| `/api/v3/computers/confirm`                                              | POST                  | confirm; an app: connectors computers only  | 2     |
| `/api/v3/computers/pairing-code`                                         | POST                  | a one-time code that pairs with no Confirm  | 2     |
| `/api/v3/computers/upgrade`                                              | POST                  | upgrade galopin in place                    | 2     |
| `/api/v3/browser/computers`                                              | GET                   | computers whose browser is ready            | 2     |
| `/api/v3/browser/default`                                                | PUT                   | default computer for browsing               | 2     |
| `/api/v3/browser/open`                                                   | POST                  | open a page on a computer                   | 2     |
| `/api/v3/projects`                                                       | GET POST              | the user's projects: list, create           | 0     |
| `/api/v3/projects/[id]`                                                  | GET PATCH DELETE      | read, change, delete                        | 0     |
| `/api/v3/projects/[id]/conversations`                                    | GET                   | own chats in it                             | 0     |
| `/api/v3/projects/[id]/conversations/[conversationId]`                   | DELETE                | take a chat out                             | 0     |
| `/api/v3/projects/[id]/files`                                            | GET POST              | project files: list, add                    | 0     |
| `/api/v3/projects/[id]/files/[fileId]`                                   | PATCH DELETE          | pin, remove                                 | 0     |
| `/api/v3/projects/[id]/files/[fileId]/retry`                             | POST                  | read a failed file again                    | 0     |
| `/api/v3/projects/[id]/members`                                          | POST DELETE           | share and unshare                           | 0     |
| `/api/v3/projects/[id]/memory`                                           | GET POST              | shared notes: list, add                     | 0     |
| `/api/v3/projects/[id]/memory/[noteId]`                                  | PATCH DELETE          | change, delete                              | 0     |
| `/api/v3/projects/[id]/past-chats`                                       | GET POST              | past-chats index, reindex                   | 0     |
| `/api/v3/projects/[id]/past-chats/retry`                                 | POST                  | retry failures                              | 0     |
| `/api/v3/projects/past-chats-models`                                     | GET                   | embedding models for the index              | 0     |
| `/api/v3/conversations`                                                  | GET POST DELETE       | list and search; create; delete all         | 1     |
| `/api/v3/conversations/[id]`                                             | GET PATCH DELETE      | settings and state; change; delete          | 1     |
| `/api/v3/conversations/[id]/title`                                       | POST                  | regenerate the title                        | 1     |
| `/api/v3/conversations/[id]/messages/[messageId]`                        | DELETE                | delete a message                            | 1     |
| `/api/v3/conversations/[id]/messages/[messageId]/cost`                   | GET                   | what a reply cost                           | 1     |
| `/api/v3/conversations/[id]/waiting-messages`                            | GET POST              | messages sent while a reply runs            | 1     |
| `/api/v3/conversations/[id]/waiting-messages/[messageId]`                | DELETE                | take a waiting message back                 | 1     |
| `/api/v3/approvals`                                                      | GET                   | what waits for an answer                    | 1     |
| `/api/v3/conversations/[id]/approvals/[approvalId]`                      | POST                  | answer it                                   | 1     |
| `/api/v3/conversations/[id]/subagents`                                   | GET                   | a conversation's helpers                    | 1     |
| `/api/v3/conversations/[id]/subagents/[uuid]`                            | GET PATCH DELETE      | what one did; archive; delete               | 1     |
| `/api/v3/conversations/[id]/subagents/[uuid]/background`                 | POST                  | move it to the background                   | 1     |
| `/api/v3/conversations/[id]/tasks`                                       | GET                   | background tasks                            | 1     |
| `/api/v3/conversations/[id]/tasks/[taskId]`                              | GET PATCH DELETE      | one task; archive; delete                   | 1     |
| `/api/v3/conversations/[id]/tasks/[taskId]/cancel`                       | POST                  | stop a task                                 | 1     |
| `/api/v3/events`                                                         | GET, stream           | everything that happens to the user         | 1     |
| `/api/v3/agents`                                                         | GET POST PATCH DELETE | agent sessions: list, start, change, delete | 3     |
| `/api/v3/agents/detail`                                                  | GET                   | one session                                 | 3     |
| `/api/v3/agents/conversations`                                           | GET DELETE            | which chat owns each session; keep one      | 3     |
| `/api/v3/agents/started`                                                 | GET                   | sessions that go with chats to be deleted   | 3     |
| `/api/v3/agents/messages`                                                | GET POST DELETE       | transcript page; send; withdraw             | 3     |
| `/api/v3/agents/stop`                                                    | POST                  | stop the turn                               | 3     |
| `/api/v3/agents/compact`                                                 | POST                  | compact the context                         | 3     |
| `/api/v3/agents/revert`                                                  | POST                  | revert, or undo it                          | 3     |
| `/api/v3/agents/revert/preview`                                          | POST                  | the files a revert would restore            | 3     |
| `/api/v3/agents/handoff`                                                 | POST                  | a new session from this one                 | 3     |
| `/api/v3/agents/commands`                                                | GET                   | slash commands                              | 3     |
| `/api/v3/agents/usage`                                                   | GET                   | a session's metered usage                   | 3     |
| `/api/v3/agents/engines`                                                 | GET                   | a computer's engines                        | 3     |
| `/api/v3/agents/engines/models`                                          | GET                   | an engine's models                          | 3     |
| `/api/v3/agents/engines/modes`                                           | GET                   | an engine's modes                           | 3     |
| `/api/v3/agents/changes`                                                 | GET                   | files a session changed                     | 3     |
| `/api/v3/agents/review-marks`                                            | GET PUT               | keep and revert marks                       | 3     |
| `/api/v3/agents/events`                                                  | GET, stream           | follow a session's transcript               | 3     |
| `/api/v3/agents/subagents`                                               | GET                   | a session's helpers                         | 3     |
| `/api/v3/agents/tool-updates`                                            | GET                   | a tool call with nothing cut                | 3     |
| `/api/v3/agents/attachments/content`                                     | GET                   | a file sent with a message                  | 3     |
| `/api/v3/agents/images`                                                  | GET                   | a picture a tool made                       | 3     |
| `/api/v3/agents/approvals`                                               | GET POST              | what waits to be allowed; answer it         | 3     |
| `/api/v3/agents/rules`                                                   | GET DELETE            | rules in force; forget one                  | 3     |
| `/api/v3/agents/connectors`                                              | GET PATCH             | connectors agents may use                   | 3     |
| `/api/v3/agents/session-connectors`                                      | GET PUT               | connectors of one session                   | 3     |
| `/api/v3/agents/auto-approval`                                           | GET PATCH             | auto-approval settings                      | 3     |
| `/api/v3/agents/auto-approval/status`                                    | GET                   | what permissions show for Auto              | 3     |
| `/api/v3/agents/auto-approval/test`                                      | POST                  | try the approval model                      | 3     |
| `/api/v3/agents/review-log`                                              | GET                   | the approval model's decisions              | 3     |
| `/api/v3/agents/profiles`                                                | GET PUT               | a computer's delegate profiles              | 3     |
| `/api/v3/agents/installed`                                               | GET PUT               | a computer's agents; choose the default     | 3     |
| `/api/v3/agents/installed/setup`                                         | PUT                   | whose settings an agent uses                | 3     |
| `/api/v3/agents/installed/tools`                                         | PUT                   | add or remove Cerea's tools for an agent    | 3     |
| `/api/v3/workspaces/files`                                               | GET                   | the files of a folder                       | 3     |
| `/api/v3/workspaces/files/detail`                                        | GET                   | one file or folder                          | 3     |
| `/api/v3/workspaces/files/status`                                        | GET                   | changed files                               | 3     |
| `/api/v3/workspaces/files/content`                                       | GET PUT DELETE        | read, save, delete a file                   | 3     |
| `/api/v3/workspaces/files/download`                                      | GET                   | a file, a folder as zip, or a picture       | 3     |
| `/api/v3/workspaces/files/search`                                        | GET                   | find by name or in contents                 | 3     |
| `/api/v3/workspaces/files/events`                                        | GET, stream           | changes to open folders                     | 3     |
| `/api/v3/workspaces/uploads`                                             | POST PATCH DELETE     | start an upload, send a piece, cancel       | 3     |
| `/api/v3/workspaces/uploads/finish`                                      | POST                  | put the uploaded file in place              | 3     |
| `/api/v3/workspaces`                                                     | GET POST PATCH DELETE | a computer's workspaces: list, open, rename | 3     |
| `/api/v3/workspaces/folders`                                             | GET                   | folder suggestions                          | 3     |
| `/api/v3/workspaces/git`                                                 | GET                   | the branch and changed files                | 3     |
| `/api/v3/workspaces/git/diff`                                            | GET                   | one file's two sides                        | 3     |
| `/api/v3/workspaces/git/branches`                                        | GET POST              | list, switch or create a branch             | 3     |
| `/api/v3/workspaces/git/stage`                                           | POST                  | stage and unstage                           | 3     |
| `/api/v3/workspaces/git/commit`                                          | POST                  | commit                                      | 3     |
| `/api/v3/terminals`                                                      | GET POST PATCH DELETE | list, open, rename, close terminals         | 3     |
| `/api/v3/terminals/ticket`                                               | POST                  | single-use ticket to connect                | 3     |
| `/api/v3/knowledge-bases`                                                | GET POST              | knowledge bases: list, create               | 0     |
| `/api/v3/knowledge-bases/status`                                         | GET                   | whether usable, search models               | 0     |
| `/api/v3/knowledge-bases/[id]`                                           | GET PATCH DELETE      | read, change the reader, delete             | 0     |
| `/api/v3/knowledge-bases/[id]/documents`                                 | GET POST              | documents: list, add an upload              | 0     |
| `/api/v3/knowledge-bases/[id]/documents/text`                            | POST                  | add a note                                  | 0     |
| `/api/v3/knowledge-bases/[id]/documents/[documentId]`                    | DELETE                | remove a document                           | 0     |
| `/api/v3/knowledge-bases/[id]/documents/[documentId]/retry`              | POST                  | prepare a failed one again                  | 0     |
| `/api/v3/knowledge-bases/[id]/documents/[documentId]/reread`             | POST                  | read the file again                         | 0     |
| `/api/v3/knowledge-bases/[id]/documents/[documentId]/text`               | GET                   | the text that was read                      | 0     |
| `/api/v3/knowledge-bases/[id]/documents/[documentId]/content`            | GET                   | the original file                           | 0     |
| `/api/v3/knowledge-bases/[id]/search`                                    | POST                  | search one base                             | 0     |
| `/api/v3/knowledge-bases/[id]/reindex`                                   | POST                  | prepare every document again                | 0     |
| `/api/v3/knowledge-bases/[id]/shares`                                    | GET POST DELETE       | sharing: list, add, remove                  | 0     |
| `/api/v3/memories`                                                       | GET POST              | memory: list, add                           | 0     |
| `/api/v3/memories/[id]`                                                  | PATCH DELETE          | change, delete                              | 0     |
| `/api/v3/skills`                                                         | GET POST              | skills: list, add                           | 0     |
| `/api/v3/skills/import`                                                  | POST                  | add from a zip                              | 0     |
| `/api/v3/skills/[id]`                                                    | GET PATCH DELETE      | read, change, delete                        | 0     |
| `/api/v3/skills/[id]/files`                                              | GET DELETE            | read, remove a bundled file                 | 0     |
| `/api/v3/tools`                                                          | GET                   | what the tools can do, and their models     | 0     |
| `/api/v3/tools/extractions`                                              | POST                  | the text of a document                      | 0     |
| `/api/v3/tools/transcripts`                                              | POST                  | the transcript of a recording, kept         | 0     |
| `/api/v3/tools/voices`                                                   | GET                   | a speech model's voices                     | 0     |
| `/api/v3/tools/speech`                                                   | POST                  | text read aloud                             | 0     |
| `/api/v3/tools/runs`                                                     | GET                   | the history of a tool                       | 0     |
| `/api/v3/tools/runs/[id]`                                                | GET DELETE            | one history entry; delete it                | 0     |
| `/api/v3/shares`                                                         | GET POST              | the user's public links: list, create       | 0     |
| `/api/v3/shares/[id]`                                                    | PATCH DELETE          | change or revoke a public link              | 0     |
| `/api/v3/usage`                                                          | GET                   | quotas and spending                         | 0     |
| `/api/v3/conversations/[id]/files/[fileId]/versions`                     | POST                  | save a new version of a file                | 0     |
| `/api/v3/conversations/[id]/files/[fileId]/versions/[versionId]/preview` | GET                   | PDF preview of an Office file               | 0     |
| `/api/v3/conversations/[id]/previews/[contentKey]`                       | GET                   | PDF preview of a file, by its content       | 0     |
| `/api/v3/conversations/[id]/office-editor`                               | POST                  | configuration for the Office editor         | 0     |
| `/api/v3/conversations/[id]/office-editor/status`                        | GET                   | is the open editor current                  | 0     |
| `/api/v3/conversations/[id]/office-editor/versions`                      | POST                  | keep the editor's content as a version      | 0     |
| `/api/v3/conversations/[id]/documents/editor`                            | POST                  | a text document's editor is open            | 0     |
| `/api/v3/conversations/[id]/documents/versions`                          | POST                  | save a hand edit of a document              | 0     |
| `/api/v3/conversations/[id]/documents/pictures`                          | POST                  | add a picture to a document                 | 0     |
| `/api/v3/conversations/[id]/documents/pictures/[sha256]`                 | GET                   | a picture of a document                     | 0     |
| `/api/v3/conversations/[id]/documents/export`                            | GET                   | Word or PDF of a document                   | 0     |
| `/api/v3/conversations/[id]/documents/files`                             | POST                  | put a Word file of a document in the chat   | 0     |
| `/api/v3/slides/logo`                                                    | GET                   | the organisation's slide logo               | 0     |
| `/api/v3/slides/pdf`                                                     | POST                  | slides as PDF                               | 0     |
| `/api/v3/slides/pptx`                                                    | POST                  | slides as PowerPoint                        | 0     |
| `/api/v3/slides/pptx/check`                                              | POST                  | which slides come out simpler               | 0     |
| `/api/v3/tables/xlsx`                                                    | POST                  | a table as Excel                            | 0     |
| `/api/v3/diagrams`                                                       | POST                  | a Mermaid diagram as a picture              | 0     |

### Sign-in and account

| Route                            | Methods        | For                                       | Place                                                   |
| -------------------------------- | -------------- | ----------------------------------------- | ------------------------------------------------------- |
| `/login`                         | GET            | start the web sign-in                     | outside: web sign-in                                    |
| `/login/callback`                | GET            | return from the identity provider         | outside: web sign-in                                    |
| `/logout`                        | POST           | sign out of the web                       | outside: web sign-in                                    |
| `/.well-known/oauth-cimd`        | GET            | client metadata for the identity provider | outside: web sign-in                                    |
| `/api/user`                      | GET            | signed-in user                            | removed: `GET /api/v3/me` replaces it                   |
| `/api/user/validate-token`       | POST           | grant admin with the server's admin token | outside: administration                                 |
| `/api/v2/user`                   | GET            | signed-in user                            | 0                                                       |
| `/api/v2/user/settings`          | GET POST       | read and save settings                    | 1                                                       |
| `/settings/(nav)`                | POST PATCH     | save settings (the web's own: PATCH)      | 1                                                       |
| `/api/v2/user/billing-orgs`      | GET            | accounts the user may bill                | 1                                                       |
| `/api/v2/user/document-reader`   | GET PUT        | default reader for uploads                | 1                                                       |
| `/api/v2/user/schedule-grant`    | GET            | background access for scheduled chats †   | 3                                                       |
| `/api/v2/user/app-sign-ins`      | GET            | connected apps, for Settings              | outside: web session only                               |
| `/api/v2/user/app-sign-ins/[id]` | DELETE         | remove a connected app                    | outside: web session only                               |
| `/api/v2/public-config`          | GET            | deployment's public settings              | 1                                                       |
| `/api/v2/feature-flags`          | GET            | what is on for this user                  | 1                                                       |
| `/api/v2/usage`                  | GET            | usage and billing report †                | 4                                                       |
| `/api/v2/export`                 | GET            | download all own data (zip)               | outside: for administrators only, which an app never is |
| `/api/v2/push`                   | GET POST PATCH | notification devices and choices          | outside: web push                                       |
| `/api/v2/push/[id]`              | DELETE         | forget a device                           | outside: web push                                       |
| `/api/v2/push/test`              | POST           | test notification                         | outside: web push                                       |

### Models

| Route                                          | Methods          | For                     | Place                        |
| ---------------------------------------------- | ---------------- | ----------------------- | ---------------------------- |
| `/api/v2/models`                               | GET              | models the user may use | 1                            |
| `/api/v2/models/[namespace]`                   | GET              | one model               | 1                            |
| `/api/v2/models/[namespace]/[model]`           | GET              | one model               | 1                            |
| `/api/v2/models/[namespace]/subscribe`         | POST             | set as the user's model | 1                            |
| `/api/v2/models/[namespace]/[model]/subscribe` | POST             | set as the user's model | 1                            |
| `/api/v2/models/old`                           | GET              | always an empty list    | removed: nothing replaces it |
| `/api/v2/custom-models`                        | GET POST         | list, create †          | 1                            |
| `/api/v2/custom-models/[id]`                   | GET PATCH DELETE | read, change, delete †  | 1                            |
| `/models/[...model]/thumbnail.png`             | GET              | link preview picture    | outside: web page asset      |

### Chats

| Route                                                    | Methods                   | For                                         | Place                      |
| -------------------------------------------------------- | ------------------------- | ------------------------------------------- | -------------------------- |
| `/conversation`                                          | GET POST                  | create a chat (`GET` redirects) †           | 1                          |
| `/conversation/[id]`                                     | POST PATCH DELETE, stream | send, edit, retry, continue †               | 1                          |
| `/conversation/[id]/stream`                              | GET, stream               | follow a running reply †                    | 1                          |
| `/conversation/[id]/stop-generating`                     | POST                      | stop a reply †                              | 1                          |
| `/conversation/[id]/wake`                                | POST                      | end a waiting turn's timer now †            | 1                          |
| `/conversation/[id]/elicitation`                         | POST                      | answer an approval or a question †          | 1                          |
| `/conversation/[id]/message/[messageId]/prompt`          | GET                       | the prompt a reply was made from            | outside: debug information |
| `/api/v2/conversations`                                  | GET DELETE                | list and search; delete all †               | 1                          |
| `/api/v2/conversations/[id]`                             | GET PATCH DELETE          | read with messages †                        | 1                          |
| `/api/v2/conversations/[id]/message/[messageId]`         | DELETE                    | delete a message †                          | 1                          |
| `/api/v2/conversations/[id]/message/[messageId]/cost`    | GET                       | what a reply cost †                         | 1                          |
| `/api/v2/conversations/[id]/title`                       | POST                      | regenerate the title †                      | 1                          |
| `/api/v2/conversations/[id]/subagents/[uuid]`            | GET PATCH DELETE          | what a sub-agent did; archive; delete †     | 1                          |
| `/api/v2/conversations/[id]/subagents/[uuid]/background` | POST                      | move it to the background †                 | 1                          |
| `/api/v2/conversations/[id]/tasks`                       | GET                       | background tasks †                          | 1                          |
| `/api/v2/conversations/[id]/tasks/[taskId]`              | GET PATCH DELETE          | one task with its thread; archive; delete † | 1                          |
| `/api/v2/conversations/[id]/tasks/[taskId]/cancel`       | POST                      | stop a task †                               | 1                          |
| `/api/v2/generations/live`                               | GET, stream               | replies running or waiting                  | 1                          |
| `/api/v2/browse/approvals`                               | GET                       | pending browsing approvals                  | 1                          |

### Chat files and code in the browser

| Route                                                       | Methods  | For                                   | Place |
| ----------------------------------------------------------- | -------- | ------------------------------------- | ----- |
| `/conversation/[id]/output/[sha256]`                        | GET      | download a file, or its thumbnail     | 1     |
| `/conversation/[id]/withheld-download`                      | GET POST | owner's download of a withheld file   | 1     |
| `/conversation/[id]/undo-change`                            | POST     | undo a replaced file                  | 1     |
| `/api/fetch-url`                                            | GET      | fetch a URL as an attachment          | 1     |
| `/api/transcribe`                                           | POST     | dictation                             | 1     |
| `/conversation/[id]/code-execution`                         | POST     | result of code run in the page †      | 1     |
| `/conversation/[id]/code-execution/paused`                  | POST     | the page running code was hidden †    | 1     |
| `/conversation/[id]/code-execution/output`                  | GET POST | upload and list a run's files         | 1     |
| `/conversation/[id]/code-execution/output/[sha256]`         | GET      | download a run's file                 | 1     |
| `/conversation/[id]/code-execution/run-files`               | POST     | attach a run's files to a message     | 1     |
| `/conversation/[id]/output/[sha256]/preview`                | GET      | PDF preview of an attachment †        | 4     |
| `/conversation/[id]/code-execution/output/[sha256]/preview` | GET      | PDF preview of a run's file †         | 4     |
| `/conversation/[id]/artifact-edit`                          | POST     | edit a document by hand †             | 4     |
| `/conversation/[id]/artifact-edit/image`                    | POST     | add a picture to a document †         | 4     |
| `/conversation/[id]/artifact-export`                        | GET POST | Word or PDF of a document †           | 4     |
| `/conversation/[id]/pdf-edit`                               | GET POST | save an edited PDF as a new version   | 4     |
| `/conversation/[id]/euro-office`                            | POST     | configuration for the Office editor † | 4     |
| `/conversation/[id]/euro-office/snapshot`                   | POST     | save a named version †                | 4     |
| `/conversation/[id]/euro-office/status`                     | GET      | is the open editor current †          | 4     |
| `/conversation/[id]/mcp-app/[sha256]`                       | GET      | an MCP app's stored page †            | 4     |
| `/conversation/[id]/mcp-app/call`                           | POST     | tool call from an MCP app †           | 4     |
| `/conversation/[id]/mcp-app/diag`                           | POST     | report that an app page failed †      | 4     |
| `/api/v2/trackio/status`                                    | GET      | is an experiment dashboard up †       | 4     |

### Artifacts and sharing

| Route                                  | Methods      | For                                  | Place                       |
| -------------------------------------- | ------------ | ------------------------------------ | --------------------------- |
| `/api/v2/artifacts`                    | GET          | list artifacts †                     | 4                           |
| `/api/v2/artifacts/download`           | GET          | download a text artifact †           | 4                           |
| `/api/v2/artifacts/versions`           | POST         | delete older versions †              | 4                           |
| `/api/v2/code/artifacts`               | GET POST     | copies of an agent's files †         | 4                           |
| `/api/v2/code/artifacts/[id]/[sha256]` | GET          | download one version †               | 4                           |
| `/api/v2/code/artifacts/[id]/edit`     | POST         | write an edit back to the computer † | 4                           |
| `/api/v2/code/artifacts/[id]/prune`    | POST         | delete older versions †              | 4                           |
| `/api/v2/shares`                       | GET POST     | the user's public links †            | 4                           |
| `/api/v2/shares/[id]`                  | PATCH DELETE | change or revoke a link †            | 4                           |
| `/api/v2/slides/logo`                  | GET          | the organisation's slide logo †      | 4                           |
| `/api/v2/slides/pdf`                   | GET POST     | slides as PDF †                      | 4                           |
| `/api/v2/slides/pptx`                  | GET POST     | slides as PowerPoint †               | 4                           |
| `/api/v2/slides/print`                 | POST         | slides as a printable page           | outside: browser print page |
| `/api/v2/table/xlsx`                   | GET POST     | a table as Excel †                   | 4                           |
| `/s/[token]`                           | GET          | public link's page                   | outside: public share page  |
| `/s/[token]/doc`                       | GET          | the shared artifact's document       | outside: public share page  |
| `/s/[token]/file/[...name]`            | GET          | download the shared file             | outside: public share page  |

### Computers, connectors and the browser

| Route                                     | Methods          | For                                            | Place                        |
| ----------------------------------------- | ---------------- | ---------------------------------------------- | ---------------------------- |
| `/api/v2/code/devices`                    | GET PATCH DELETE | paired computers: list, confirm, revoke        | 2                            |
| `/api/v2/local-connectors`                | GET              | computers that serve connectors †              | 2                            |
| `/api/v2/local-connectors/machines/[id]`  | PATCH DELETE     | approve or revoke one †                        | 2                            |
| `/api/v2/local-connectors/tools`          | GET              | a local server's tools †                       | 2                            |
| `/api/v2/local-connectors/oauth/start`    | POST             | sign in to a local server †                    | 2                            |
| `/api/v2/local-connectors/oauth/callback` | GET              | return from its authorization server           | outside: browser redirect    |
| `/api/v2/local-connectors/own-machine`    | POST             | desktop app offers its computer                | outside: present desktop app |
| `/api/mcp/servers`                        | GET              | the deployment's connectors                    | 2                            |
| `/api/mcp/health`                         | POST             | test a server and list its tools               | 2                            |
| `/api/v2/mcp/connectors`                  | GET POST         | list and add connectors                        | 2                            |
| `/api/v2/mcp/connectors/[id]`             | GET POST DELETE  | probe, sign in, disconnect, delete             | 2                            |
| `/api/v2/mcp/switches`                    | PUT              | switch a connector on or off †                 | 1                            |
| `/mcp/callback`                           | GET              | return from a connector's authorization server | outside: browser redirect    |
| `/mcp/signed-in`                          | load             | where an app's connector sign-in ends          | outside: browser redirect    |
| `/api/v2/browser/computers`               | GET              | computers with a ready browser †               | 2                            |
| `/api/v2/browser/default`                 | PUT              | default computer for browsing †                | 2                            |
| `/api/v2/browser/open`                    | POST             | open a page on a computer †                    | 2                            |
| `/api/v2/browser-extension/config`        | GET              | how the extension signs in                     | outside: browser extension   |
| `/api/v2/browser-extension/download`      | GET              | the extension as a zip, for users              | outside: browser extension   |

### Agents

| Route                                                                         | Methods     | For                                        | Place |
| ----------------------------------------------------------------------------- | ----------- | ------------------------------------------ | ----- |
| `/api/v2/code/status`                                                         | GET         | may this user use agents now †             | 3     |
| `/api/v2/code/[...path]`                                                      | any         | unknown agent paths                        | 3     |
| `/api/v2/code/local-agents`                                                   | GET PUT     | connectors agents may use †                | 3     |
| `/api/v2/code/connectors`                                                     | GET PUT     | connectors of one session †                | 3     |
| `/api/v2/code/auto-approval`                                                  | GET         | what the composer shows for Auto †         | 3     |
| `/api/v2/code/auto-approval/settings`                                         | GET PUT     | the user's auto-approval settings †        | 3     |
| `/api/v2/code/auto-approval/test`                                             | POST        | try the approval model on standard cases † | 3     |
| `/api/v2/code/review-log`                                                     | GET         | the approval model's decisions †           | 3     |
| `/api/v2/code/agents/[id]/stream`                                             | GET, stream | a session's timeline †                     | 3     |
| `/api/v2/code/agents/[id]/usage`                                              | GET         | a session's metered usage †                | 3     |
| `/api/v2/code/attachments/[key]`                                              | GET POST    | upload and list attachments †              | 3     |
| `/api/v2/code/attachments/[key]/[sha256]`                                     | GET         | download one †                             | 3     |
| `/api/v2/code/workspaces/[id]/files-events`                                   | GET, stream | changes to open files †                    | 3     |
| `/api/v2/code/v1/permissions/pending`                                         | GET         | approvals waiting †                        | 3     |
| `/api/v2/code/v1/profiles`                                                    | GET POST    | a computer's delegate profiles †           | 3     |
| `/api/v2/code/v1/providers`                                                   | GET         | providers on a computer †                  | 3     |
| `/api/v2/code/v1/providers/[...provider]/models`                              | GET         | their models †                             | 3     |
| `/api/v2/code/v1/providers/[...provider]/modes`                               | GET         | their modes †                              | 3     |
| `/api/v2/code/v1/agents`                                                      | GET POST    | list and start sessions †                  | 3     |
| `/api/v2/code/v1/agents/[id=codeId]`                                          | GET DELETE  | read, delete †                             | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/archive`                                  | POST        | archive †                                  | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/attachments/[sha=sha256]`                 | GET         | a picture from the timeline †              | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/cancel`                                   | POST        | stop the turn †                            | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/changes`                                  | GET         | files changed by a turn or session †       | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/command`                                  | POST        | run a slash command †                      | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/commands`                                 | GET         | list slash commands †                      | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/compact`                                  | POST        | compact the context †                      | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/dequeue`                                  | POST        | withdraw a queued message †                | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/diff`                                     | GET         | uncommitted changes †                      | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/effort`                                   | POST        | set reasoning effort †                     | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/handoff`                                  | POST        | hand over to a new session †               | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/history`                                  | GET         | older timeline †                           | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/messages`                                 | POST        | send a message †                           | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/mode`                                     | POST        | set the mode †                             | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/model`                                    | POST        | set the model †                            | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/name`                                     | POST        | rename †                                   | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/permission-approvals/[approvalId=codeId]` | DELETE      | forget an "Always allow" †                 | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/permission-mode`                          | POST        | set how approvals work †                   | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/permission-rules`                         | GET         | rules in force †                           | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/permissions/[requestId=codeId]`           | POST        | answer an approval †                       | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/questions/[requestId=codeId]`             | POST        | answer a question †                        | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/revert`                                   | POST        | revert to a message †                      | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/review-marks`                             | GET POST    | keep or revert marks †                     | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/subagents`                                | GET         | list sub-agents †                          | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/subagents/[subId=codeId]/timeline`        | GET         | a sub-agent's timeline †                   | 3     |
| `/api/v2/code/v1/agents/[id=codeId]/unrevert`                                 | POST        | undo the revert †                          | 3     |

### Workspaces, files, git and terminals

| Route                                                        | Methods  | For                            | Place |
| ------------------------------------------------------------ | -------- | ------------------------------ | ----- |
| `/api/v2/code/v1/workspaces`                                 | GET POST | list, open †                   | 3     |
| `/api/v2/code/v1/workspaces/suggest`                         | GET      | folder suggestions †           | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]`                     | GET      | read one †                     | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/agents`              | GET      | its sessions †                 | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/archive`             | POST     | archive †                      | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/title`               | POST     | rename †                       | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files`               | GET      | list a folder †                | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/content`       | GET POST | read and save a file †         | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/delete`        | POST     | delete †                       | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/download`      | GET      | download a file †              | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/find`          | GET      | find by name †                 | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/grep`          | GET      | search contents †              | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/raw`           | GET      | file bytes for a preview †     | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/stat`          | GET      | one file's details †           | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/status`        | GET      | changed files †                | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/upload/begin`  | POST     | start an upload †              | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/upload/chunk`  | POST     | send a piece †                 | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/upload/commit` | POST     | finish †                       | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/upload/abort`  | POST     | cancel †                       | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/files/zip`           | GET      | download a folder †            | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/git/branch`          | POST     | switch or create a branch †    | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/git/branches`        | GET      | list branches †                | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/git/commit`          | POST     | commit †                       | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/git/diff`            | GET      | diff †                         | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/git/stage`           | POST     | stage †                        | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/git/status`          | GET      | status †                       | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/git/unstage`         | POST     | unstage †                      | 3     |
| `/api/v2/code/v1/workspaces/[id=codeId]/terminals`           | GET POST | list and open terminals †      | 3     |
| `/api/v2/code/v1/terminals/[id=codeId]`                      | DELETE   | close †                        | 3     |
| `/api/v2/code/v1/terminals/[id=codeId]/name`                 | POST     | rename †                       | 3     |
| `/api/v2/code/v1/terminals/[id=codeId]/ticket`               | POST     | single-use ticket to connect † | 3     |

### Cloud environments and schedules

| Route                              | Methods               | For                                                   | Place            |
| ---------------------------------- | --------------------- | ----------------------------------------------------- | ---------------- |
| `/api/v3/cloud-environments`       | GET POST PATCH DELETE | the user's environments: list, create, rename, delete | 3                |
| `/api/v3/cloud-environments/start` | POST                  | start                                                 | 3                |
| `/api/v3/cloud-environments/stop`  | POST                  | stop                                                  | 3                |
| `/api/v2/code/cloud`               | GET POST              | list, create †                                        | 3                |
| `/api/v2/code/cloud/[id]`          | GET PATCH DELETE      | status, rename, delete †                              | 3                |
| `/api/v2/code/cloud/[id]/start`    | POST                  | start †                                               | 3                |
| `/api/v2/code/cloud/[id]/stop`     | POST                  | stop †                                                | 3                |
| `/api/v2/code/cloud/availability`  | GET                   | are they on and healthy †                             | 3                |
| `/api/v2/code/cloud/enrol`         | POST                  | environment enrols                                    | outside: galopin |
| `/api/v2/code/cloud/token`         | POST                  | environment refreshes its token                       | outside: galopin |
| `/api/v2/code/cloud/revoke`        | POST                  | environment revokes its token                         | outside: galopin |
| `/api/v2/code/schedules`           | GET POST              | list, create †                                        | 3                |
| `/api/v2/code/schedules/[id]`      | GET PATCH DELETE      | read, change, delete †                                | 3                |
| `/api/v2/code/schedules/[id]/run`  | POST                  | run now †                                             | 3                |
| `/api/v2/code/schedules/[id]/runs` | GET                   | history †                                             | 3                |
| `/api/v2/code/schedules/preview`   | POST                  | next run times †                                      | 3                |
| `/api/v3/schedules`                | GET POST PATCH DELETE | schedules: list, make, change, delete                 | 3                |
| `/api/v3/schedules/detail`         | GET                   | one schedule                                          | 3                |
| `/api/v3/schedules/run`            | POST                  | run now                                               | 3                |
| `/api/v3/schedules/runs`           | GET                   | history                                               | 3                |
| `/api/v3/schedules/preview`        | POST                  | next run times                                        | 3                |
| `/api/v3/schedules/access`         | GET                   | background access                                     | 3                |

### Projects, knowledge, memory and skills

| Route                                                  | Methods          | For                                                      | Place                   |
| ------------------------------------------------------ | ---------------- | -------------------------------------------------------- | ----------------------- |
| `/api/v2/projects`                                     | GET POST         | list, create †                                           | 4                       |
| `/api/v2/projects/[id]`                                | GET PATCH DELETE | read, change, delete †                                   | 4                       |
| `/api/v2/projects/[id]/conversations`                  | GET              | own chats in it †                                        | 4                       |
| `/api/v2/projects/[id]/conversations/[conversationId]` | DELETE           | take a chat out †                                        | 4                       |
| `/api/v2/projects/[id]/documents`                      | GET POST         | project files: list, add †                               | 4                       |
| `/api/v2/projects/[id]/documents/[docId]`              | PATCH DELETE     | pin, remove                                              | 4                       |
| `/api/v2/projects/[id]/documents/[docId]/retry`        | POST             | read a failed file again †                               | 4                       |
| `/api/v2/projects/[id]/memory`                         | GET POST         | shared notes: list, add †                                | 4                       |
| `/api/v2/projects/[id]/memory/[noteId]`                | PATCH DELETE     | change, delete                                           | 4                       |
| `/api/v2/projects/[id]/past-chats`                     | GET POST         | past-chats index, reindex †                              | 4                       |
| `/api/v2/projects/[id]/past-chats/retry`               | POST             | retry failures †                                         | 4                       |
| `/api/v2/projects/[id]/shares`                         | POST DELETE      | share and unshare †                                      | 4                       |
| `/api/v2/projects/past-chats-models`                   | GET              | embedding models for the index †                         | 4                       |
| `/api/v2/gateway/[...path]`                            | GET POST DELETE  | knowledge bases; billing groups and models for sharing † | 4                       |
| `/api/v2/memory`                                       | GET POST         | list, add †                                              | 4                       |
| `/api/v2/memory/[id]`                                  | PATCH DELETE     | change, delete †                                         | 4                       |
| `/api/v2/skills`                                       | GET POST         | list, add                                                | 4                       |
| `/api/v2/skills/[id]`                                  | GET PATCH DELETE | read, change, delete                                     | 4                       |
| `/api/v2/skills/[id]/files/[...path]`                  | GET DELETE       | read, remove a bundled file                              | 4                       |
| `/api/v2/skills/[id]/restore`                          | POST             | restore a built-in skill (admin)                         | outside: administration |
| `/api/v2/skills/admin/[name]`                          | GET              | read a deployment skill †                                | 4                       |

### Tools

| Route                      | Methods    | For                         | Place |
| -------------------------- | ---------- | --------------------------- | ----- |
| `/api/v2/tools/extract`    | POST       | text from a document †      | 4     |
| `/api/v2/tools/speech`     | GET POST   | voices, speech from text †  | 4     |
| `/api/v2/tools/transcribe` | POST       | transcript of a recording † | 4     |
| `/api/v2/tools/runs`       | GET        | history †                   | 4     |
| `/api/v2/tools/runs/[id]`  | GET DELETE | one entry: read, delete †   | 4     |

### Administration

| Route                              | Methods   | For                              | Place                      |
| ---------------------------------- | --------- | -------------------------------- | -------------------------- |
| `/api/v2/admin/agent-review`       | GET PUT   | approval model switch            | outside: administration    |
| `/api/v2/admin/agent-review/log`   | GET       | approval model's log             | outside: administration    |
| `/api/v2/admin/own-models`         | GET PUT   | models outside Pystino switch    | outside: administration    |
| `/api/v2/admin/browser`            | GET PUT   | browser use settings             | outside: administration    |
| `/api/v2/admin/chat-tool-approval` | GET PUT   | tool approval policy             | outside: administration    |
| `/api/v2/admin/cloud-environments` | GET PUT   | cloud environments switch        | outside: administration    |
| `/api/v2/admin/code-mode`          | GET PATCH | code mode switch                 | outside: administration    |
| `/api/v2/admin/compaction`         | GET PATCH | long chat summary threshold      | outside: administration    |
| `/api/v2/admin/connector-modes`    | PUT       | how connectors are offered       | outside: administration    |
| `/api/v2/admin/delegation`         | GET PATCH | sub-agents switch                | outside: administration    |
| `/api/v2/admin/dictation`          | GET PATCH | dictation mode                   | outside: administration    |
| `/api/v2/admin/document-reader`    | GET PUT   | default document reader          | outside: administration    |
| `/api/v2/admin/fetching`           | GET       | URL fetching status              | outside: administration    |
| `/api/v2/admin/hidden-models`      | GET PUT   | models hidden from pickers       | outside: administration    |
| `/api/v2/admin/images`             | GET PUT   | image model                      | outside: administration    |
| `/api/v2/admin/instructions`       | GET PUT   | instructions for every chat      | outside: administration    |
| `/api/v2/admin/knowledge`          | GET PUT   | knowledge settings               | outside: administration    |
| `/api/v2/admin/knowledge/reindex`  | POST      | re-embed a knowledge base        | outside: administration    |
| `/api/v2/admin/mcp-apps`           | GET PATCH | where MCP apps show              | outside: administration    |
| `/api/v2/admin/services`           | GET       | services report                  | outside: administration    |
| `/api/v2/admin/services/updates`   | POST      | check for updates                | outside: administration    |
| `/api/v2/admin/shares`             | GET PATCH | all public links, sharing switch | outside: administration    |
| `/api/v2/admin/shares/[id]`        | DELETE    | remove a link                    | outside: administration    |
| `/api/v2/admin/slides`             | GET PUT   | slide brand                      | outside: administration    |
| `/api/v2/admin/starters`           | GET PUT   | starter suggestions switch       | outside: administration    |
| `/api/v2/admin/storage`            | GET PATCH | how long files are kept          | outside: administration    |
| `/api/v2/admin/title-model`        | GET PUT   | title model                      | outside: administration    |
| `/api/v2/admin/transcription`      | GET PUT   | transcription model              | outside: administration    |
| `/api/v2/admin/web-search`         | GET       | search backend                   | outside: administration    |
| `/api/v2/debug/config`             | GET       | configuration for debugging      | outside: debug information |
| `/admin/stats/compute`             | POST      | start the statistics job         | outside: administration    |

### Servers and other programs

| Route                           | Methods                        | For                              | Place                      |
| ------------------------------- | ------------------------------ | -------------------------------- | -------------------------- |
| `/api/v2/runs/[id]/mcp`         | POST                           | tools of a running reply         | outside: galopin           |
| `/api/v2/transfer/blob`         | GET HEAD                       | machine downloads (`Range`)      | outside: machine transfers |
| `/api/v2/transfer/files/[[id]]` | HEAD OPTIONS POST PATCH DELETE | machine uploads (tus)            | outside: machine transfers |
| `/galopin/[file]`               | GET                            | galopin's binaries and installer | outside: galopin           |
| `/euro-office/callback/[token]` | POST                           | the Office server reports        | outside: Office server     |
| `/euro-office/file/[token]`     | GET                            | the Office server reads a file   | outside: Office server     |
| `/internal/erasure`             | POST                           | the gateway erases a user        | outside: internal service  |
| `/internal/erasure/preview`     | POST                           | what would be erased             | outside: internal service  |
| `/healthcheck`                  | GET                            | liveness and readiness           | outside: operations        |
| `/metrics`                      | GET                            | metrics                          | outside: operations        |
| `/manifest.webmanifest`         | GET                            | web app manifest                 | outside: web page asset    |

### Pages and redirects

| Route                  | Methods     | For                                          | Place                   |
| ---------------------- | ----------- | -------------------------------------------- | ----------------------- |
| `/`                    | layout load | session, features, slide look for every page | 1                       |
| `/admin`               | layout load | admin gate                                   | outside: administration |
| `/admin/auto-approval` | load        | old address                                  | outside: administration |
| `/admin/delegation`    | load        | old address                                  | outside: administration |
| `/admin/fetch`         | load        | old address                                  | outside: administration |
| `/admin/instructions`  | load        | old address                                  | outside: administration |
| `/admin/voice`         | load        | old address                                  | outside: administration |
| `/admin/web-search`    | load        | old address                                  | outside: administration |
| `/code`                | load        | gate of the agents page                      | 3                       |
| `/resources`           | load        | old tab addresses                            | outside: web redirect   |
| `/tools`               | layout load | which tools can work                         | 4                       |
| `/tools/extraction`    | load        | extraction history                           | 4                       |
| `/tools/schedules`     | load        | redirect when schedules are off              | outside: web redirect   |
| `/tools/transcription` | load        | transcription history                        | 4                       |
| `/schedules`           | GET         | old address                                  | outside: web redirect   |
| `/schedules/[...rest]` | GET         | old address                                  | outside: web redirect   |
| `/workspace`           | GET         | old address                                  | outside: web redirect   |
| `/workspace/[...rest]` | GET         | old address                                  | outside: web redirect   |
