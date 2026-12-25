# The public API (`/api/v3`)

The API native apps and, area by area, the web interface use (ADR 0169). One entry per endpoint
describes it; the server checks every request against the entry, and the OpenAPI file is generated
from the same entries.

| Where                      | What                                                       |
| -------------------------- | ---------------------------------------------------------- |
| `src/lib/api/v3/`          | The contract: entries, `registry.ts`, the document builder |
| `src/lib/server/api/v3/`   | `apiRoute`, the error shape, the list cursor               |
| `src/routes/api/v3/`       | One route file per path                                    |
| `docs/api/openapi-v3.json` | The generated OpenAPI 3.1 document, committed              |
| `GET /api/v3/openapi.json` | The same document, served                                  |

Approvals, the event stream and the limits on streams: [public-api-feed.md](public-api-feed.md).

## Adding an endpoint

1. Write the entry with `defineEndpoint` in `src/lib/api/v3/` and add it to `registry.ts`. Shared
   code: no server imports. `recentSignIn` has no default: say `true` for whatever needs a sign-in
   from the last 7 days in the web interface (agents, computers, terminals, schedules, and turning
   on shared folders or the browser for a computer).
2. Add `src/routes/<path>/+server.ts`, with `{id}` in the path as an `[id]` directory:

   ```ts
   export const GET = apiRoute(entry, ({ locals, params, query }) => value);
   export const fallback = apiMethodNotAllowed;
   ```

3. Return the value; the wrapper sends the fields the response schema names and no others. A `Date`
   is sent as ISO 8601. Only a stream (an entry with `events`) returns its own `Response`.
4. Refuse with `throw new ApiProblem(code, detail)`. `detail` reaches the user's app. A new code
   goes into `ERROR_CODES` (`problem.ts`), and into the entry's `errors`. Data a client needs with
   it goes in `details` (`new ApiProblem(code, detail, { details })`), described per code in
   `problemSchema`.
5. Run `npm run api-schema` and commit `docs/api/openapi-v3.json`.
6. Add the route file's row to [public-api-routes.md](public-api-routes.md), which gives every route
   of the app a step or a place outside the API. The same holds for any new, renamed or removed
   route, in or outside `/api/v3`: `routeTable.spec.ts` fails until the table agrees.

A `raw` entry is for a request or an answer that is not JSON (a file's bytes, tus): the handler
reads the body and answers its own `Response` after the usual checks of the caller, path and query;
`raw` describes the headers and media types for the OpenAPI file.

`ownResponse: true` lets a handler answer its own `Response`, unparsed: only for a body built once
from code, as `openapi.json` is, never for anything of a user's.

A handler that needs a web session refuses when `locals.appSignIn` is set (see `src/app.d.ts`).

`locals.token` is the user's full gateway token, for an app's request as for the web's. A v3 route
never forwards it to a gateway administration endpoint and never derives administrator rights from
it: an app has none, even when its user is an administrator.

## Models, settings and dictation

- **Model and connector ids hold slashes** (`org/name`), so they never go in a path: many
  proxies change an encoded slash. One model is `GET /models?id=`, and a connector is switched
  with its id in the body of `PATCH /connectors`.
- **A default the user may not use** is `defaultModelId: null`. A gateway 403 on the user's model
  list means the billing account grants nothing, unlike an outage, which lists the whole catalogue.
  The web's pages (`webModels`) list the whole catalogue for both, as a chat needs a model to draw.
- A model's `abilities` already include the user's own switches in the settings.
- **`PATCH /settings`** changes the fields sent in one write. The per-model records change per
  model id (null removes one) and are written only if unchanged since they were read, so two
  devices do not undo each other. The web interface sends the fields that changed, and only its
  own settings go to `/settings`.
- **`Prefer: return=minimal`** (RFC 7240) on `PATCH /settings` is answered 204 with
  `Preference-Applied: return=minimal`. The answer asks the gateway for the user's models, which a
  caller that drops it need not wait for. What is still asked of the gateway is a check of
  `defaultModelId` or `billingAccountId` when one is sent; a switch asks nothing. An entry takes
  the header with `preferMinimal: true`.
- **A settings row has a size limit** in bytes (`settings_too_large`), well below what the web's
  save of the whole row accepts.
- **A route's own refusals that need no body** (a feature off, a missing token, a rate limit) go
  in `apiRoute`'s `before`, which runs before the body is read.
- **Connectors** are switched per user (ADR 0104): there is no switch per tool or per chat.
  With an app's token, turning on a computer's connector asks for a recent sign-in; the web's
  cookie session is not asked, as the web never did. Only some requests need it, so the entry
  lists `reauth_required` and the route calls `requireRecentSignIn`.
- **Left out of the settings**, as only the web page uses them: `accent`, `sidebar`, `background`,
  `streamingMode`, `directPaste`, `hapticsEnabled`, `hidePromptExamples` and
  `pyodidePyPiInstallEnabled` (Python in the browser).
- **`me.recentSignInUntil`** is when what asks for a recent sign-in stops answering; with
  `features.agents` it is what the web reads to draw the Agents panel or ask for a new sign-in
  (`loadCodeStatus`, `code/agents.ts`).
- **Left out of `me.features`**, of what the web reads: sign-in and administrator flags, the task
  model, the PyPI switch, the console link, and the settings for pairing a computer (step 2). The
  console link and the administration link are in `me.webPages`, as addresses to open in the
  browser. They grant nothing: `webPages.administration` says the gateway lists the user as an
  administrator also to an app, whose token still has no administrator rights (ADR 0169), and the
  pages check again. `administration` is null when the gateway cannot be asked.
- **A multipart entry** says `bodyType: "multipart"`; its body schema's fields are the parts.

## Connector settings and the choice of browser

- **One implementation:** `server/mcp/manage.ts` serves `/api/v3/connectors` (apps and the web's
  Resources) and the old `/api/v2/mcp/connectors` (the admin screen); it refuses with `ConnectorRefusal`, which each words its own way. The API
  is never an administrator: a deployment's connector is read-only apart from the switch, the
  user's sign-in and their own key.
- **Secrets are never answered**, header prefixes included. A personal connector's address is
  answered as the user typed it, as on the web. `health.ts` removes a credential a server echoes
  from the error it records and logs.
- **A change of address** (`PATCH` with a `url`) is refused unless `auth` comes with it for a
  stored key moving to another origin (a new key or client, or `none`), and for a hand-entered
  client moving anywhere.
- **A sign-in or key is bound to the address it was made for** (`mcpTokens.url`,
  `mcp/signInRow.ts`): a refresh, a code exchange or a saved key that was under way while the
  address changed leaves a row that counts as none. A row from before this has no `url` and is
  accepted; an edit of the address stamps the old one first. A check, a re-check and a client
  registration likewise write only to the address they read.
- **Replacing one's own key** sends the feed's `connector` event: it sets `signedInAt`.
- **Two edits at once:** `editConnector` writes only the row it read, redoes the edit on the new
  row, and after three misses answers `conflict`. Sign-ins are dropped after the write.
- **Check** on an `oauth` connector with a usable sign-in only lists its tools. A probe alone never
  turns `oauth` into `none`. A re-check does when the user holds no sign-in and the server lists its
  tools without one; `PATCH` with `auth` `none` does when asked.
- **A computer's connector** is listed, switched, read (with the tools its computer lists, or why
  not) and signed in to; every other call answers `conflict`, as the web has no such action.
- **Signing in** (`POST /connectors/sign-in`) returns the address to open in the system browser,
  which must be signed in to Cerea as the same user. The callback ends on `/mcp/signed-in`
  instead of the chat. That page and `/mcp/callback` are open to a signed-out browser: nothing is
  exchanged or spent then, and the user is told to sign in and come back. A declined sign-in is
  said to be declined, with no sign-in asked.
- **An app's flow** is marked in its `state` (`app.` before the random part), so the small page is
  chosen also once the state is spent or expired. A forged mark gets only that page.
- **The way back after signing in:** the callback's query is kept in an HttpOnly, SameSite=Lax
  cookie of its own per flow (10 minutes, cleared on use), and the addresses carry only its id, so
  two flows open at once each finish their own. It is kept only while that `state` is pending, and
  holds only `state`, `code`, `error` and `iss`. Both routes answer `Referrer-Policy: no-referrer`.
  A query too long for a cookie is not kept: the user signs in and starts again.
- **The outcome:** a successful sign-in shows in the connector's `status`, and the feed says to read
  it: the `connector` event, or the `computer` event for a connector on a computer. A declined or
  failed one changes nothing and sends nothing: an app needs a time limit on its wait.
- **No rate limit** is on adding, checking, signing in or saving a key, as in the web's routes.
- **The browser** (`/api/v3/browser/*`) shares `browser/openRequest.ts` with the old route.
- **The list for a settings screen:** `GET /connectors?include=detail` adds `detail` (what
  `/connectors/detail` adds) or, for a computer's connector, `computer`. The web reads every page
  and draws from it (`utils/connectorsApi.ts`).
- **What only the web's cookie session gets** (no app token), so that its screens did not change:
  `next` on sign-in (the page to come back to; the callback keeps only its path and query, and ignores a path
  that resolves to `//host`), a
  `PATCH` that moves a connector's address without restating its key or client, and its own
  sentences for "nothing can be stored here" and for a sign-in that could not start.

## Computers

`/api/v3/computers` is one list of what the Agents panel and Resources > Connectors show
(`code/computers.ts`). Each right has its web list's gate, and a user acts only on a computer they
see:

| Rights           | Sees                                                         | May                                                                  |
| ---------------- | ------------------------------------------------------------ | -------------------------------------------------------------------- |
| coding agents    | agent computers, one the gateway revoked included            | confirm, remove, upgrade, `agents`, `neverReview`                    |
| local connectors | connectors computers, paired agent computers with `mcp.json` | confirm (connectors computers), remove, connector detail and sign-in |
| both             | both sets                                                    | all of the above                                                     |
| neither          | `not_found`                                                  | nothing                                                              |

- "Coding agents" is `codeAgentsAllowedFor`; "local connectors" is the deployment switch, as the
  old routes ask. So with the switch on, a user granted neither still has the connectors rows,
  although `me.features.agents` and `me.features.localConnectors` are both false: `localConnectors`
  is the user's own grant, not whether `/computers` answers.
- **An app that ships galopin** finds its own computer by `machineId`. Nothing starts a pairing over
  the API, as the web starts none: galopin signs in at the identity provider by itself (`galopin
enroll --cerea … --loopback`, with `GALOPIN_NO_BROWSER=1` to be handed the address), and the
  computer appears once `galopin run` connects. A coding-agent computer then waits for the user's
  Confirm in the web interface; a connectors one does not, and starts with its shared folders and
  browser off until the user turns them on (`PATCH /connectors`).
- Without the right to coding agents, `PATCH` of `agents` or `neverReview` answers `forbidden`,
  upgrade answers `upgrade_unavailable`, and a computer the user does not see is `not_found`;
  `computer_not_for_agents` is about the computer. Switching agents off also needs the user's `local_connectors`, or the computer
  would be left with nothing.
- A recent sign-in is asked for confirm, upgrade and every `PATCH` (`agents` and `neverReview`,
  each way), from the web's cookie session too (ADR 0169 section 6). Reading and `DELETE` do not ask:
  the old Connectors list and removal (`/api/v2/local-connectors`) asked for none. The web's
  `/api/v2/code/` asks it of every call, unchanged.
- **A computer with coding agents is confirmed only in the web interface.** Confirming is the user's
  click, and an app cannot show that there was one, so an app gets `confirm_in_browser` and opens
  `<issuer>/code` in the browser; the `computer` event tells it when the user has confirmed.
- **`GET /computers?include=agents`** adds `agents.detail`: what the web's session screens read of
  `/api/v2/code/devices` (engines, capabilities, policy, credential, machine id, run mode, cloud
  environment), mapped in `serialize/computerAgent.ts`. Each wire field is sent or named there as
  left out. It needs a recent sign-in, as that route does. It asks no computer for its connectors
  (they are what each last said): a session screen reads it every few seconds. The web's cookie
  session also gets `agents.detail.web` (the shared folders, how galopin runs and is upgraded).
- **The web interface** draws Resources > Connectors from this list (`localConnectorsApi.ts`):
  the computers with `connectors.offered`, newest `updatedAt` first. Both its screens change a
  computer here. The Agents panel lists from `?include=agents` (`code/deviceRow.ts`); only a cloud
  environment's computer is still removed at `/api/v2/code/devices`.
- **What only the web's cookie session gets**: `next` on a computer's sign-in, as for any other
  connector. An app's sign-in ends on `/mcp/signed-in`.
- The `computer` event is not filtered by the two rights: the shared reader would have to ask the
  gateway with the token of whichever stream started it. It carries the id of the user's own
  computer and no more; what they may see is decided when they read the list. A
  right given or taken away rings nothing: a client reads `/me` and `/computers` again after a
  reconnect, which the server forces every 8 to 10 minutes.
- The `computer` event is read from the rows and the machine registry, rung on `computers:{owner}`;
  one computer is reported at most every 5 seconds. Online is what this process's registry holds,
  as in the list.

## Agents, workspaces, terminals, cloud environments, schedules

Each group has its own files: `src/lib/api/v3/<group>.ts` (entries, in the array `registry.ts`
already lists), `server/api/v3/<group>.ts` and `server/code/panel/<group>.ts`, plus its routes and
specs.

- **Entries** say `recentSignIn: true` (`agentGuards.spec.ts`; `/schedules/access` is the one
  exception) and no route of theirs reads `isAdmin`.
- **A computer** is named `computerId` (`agentCommon.ts`), in the query of a GET or DELETE and of
  raw bytes, in the body otherwise. `codeId` is there for the other ids. Such a route is `agentRoute`: the handler gets `device`,
  `deviceId` and `link`, the user's own computer, confirmed and running agents. One that names no
  computer is `apiRoute` with `{ before: requireAgents }`. Schedules never ask for agents.
- **Refusals come from the code both routes share** (`server/code/panel/`). Move an old route's
  checks there and have them `refuse(status, code, message)`: the old route answers its `status`
  and `message` as before, `/api/v3` answers `code`. `callOp` does this for what a computer
  answers, and `opRefusal` for a caller that answers its own way, such as with a body. Never
  `error()` in shared code: an app would get a code guessed from the status.
- Call the computer through `callOp`, after the deployment's switches, the computer's policy and its
  capabilities (`gates.ts`): that order is what an offline or refusing computer is answered by.
- List in `errors` what it can answer: `COMPUTER_ERRORS` or `COMPUTER_CALL_ERRORS`, and its own,
  such as `file_changed` or `commit_failed`. In tests a handler that answers a code its entry does
  not list fails with `internal`.
- `computer_offline` means nothing was done. `computer_did_not_answer` means it may have been done:
  an app looks before trying again.
- `agentGuards.spec.ts` holds every such route to `agentRoute`, or to `before: requireAgents`
  itself; a route's other checks go in its handler.
- **A repeated query parameter** (`path=a&path=b`) is a `z.array` in the entry's `query`, not
  behind `z.preprocess` or a union.

```ts
export const getGitStatusEndpoint = defineEndpoint({
	name: "getGitStatus",
	method: "GET",
	path: "/api/v3/workspaces/git",
	area: "agents",
	access: "user",
	recentSignIn: true,
	summary: "The git status of a workspace.",
	query: z.object({ computerId, workspaceId: codeId }),
	errors: COMPUTER_CALL_ERRORS,
	response: gitStatus,
});

export const GET = agentRoute(
	getGitStatusEndpoint,
	async ({ event, device, deviceId, link, query: { workspaceId } }) => {
		await requireGitAllowed(event, device, deviceId, workspaceId, false);
		return toGitStatus(await callOp(() => link.gitStatus({ workspaceId })));
	}
);
```

## Agent sessions

`lib/api/v3/agentSessions.ts`; what both interfaces do on a computer is in `server/code/panel/`
(`sessions.ts`, `handoff.ts`, `providers.ts`). The transcript and its stream:
[public-api-agent-timeline.md](public-api-agent-timeline.md).

- **Lists say when they are not whole.** `GET /agents` answers `complete: false` when an engine did
  not answer or cannot list its sessions: a client keeps what it had of a session that is missing.
  `DELETE /agents` is 204 only when the computer confirmed it.
- **No paging by position over a computer's answer.** It is asked again for each page and its order
  can change (ACP engines list from a map). `GET /agents` pages in id order, the cursor being the
  last id (`pageById`); engines, models, modes and commands are answered whole.
- **Which conversation started a session** is its own list, `GET /agents/conversations`, not a
  field of the session: the links are Cerea's, so one call covers every computer, offline ones
  included, and a chat archived or a link written after a session was listed needs no computer
  asked again. Its pages go by computer and session id, the order of the unique index.
- **`PATCH /agents` takes one field.** Each is its own call to the computer, and two could half
  succeed.
- **Repeats.** `POST /agents/messages` takes the sender's `messageId` (the machine's
  `clientMessageId`), to find the message again after `computer_did_not_answer`. It does not make a
  repeat safe: only the ACP backend skips an id it has sent. Starting and handing off have no id at
  all.
- **Files** come from `/uploads` and are stored in the session's attachment store, as the web's
  composer stores them. `takeUploads` takes an `UploadTarget` for this; the claim's message id is
  `code:<session>:<message>` and its conversation id the computer's. A send that fails gives the
  uploads back, a `computer_did_not_answer` included. The session is asked for first, so that
  nothing is read or billed for one that is not there. Each send marks its copies (`metadata.take`):
  a refused one removes them unless another call of the message holds the claim, one that may have
  arrived keeps them. What goes to the computer, a withholding included, is what `takeUploads`
  answered for this send.
- **A prompt from an app** is recorded as typed by the user, with the app sign-in's id
  (`codeMessageOrigins.appSignInId`).

## Terminals

`/api/v3/terminals*` (`lib/api/v3/terminals.ts`) shares the gate and `server/code/panel/terminals.ts`
with the old routes. The socket, both addresses, is `server/code/terminalServer.ts`; its messages and
resuming are [public-api-terminals.md](public-api-terminals.md).

- **The ticket** is bound to the sign-in that asked, an app's included. Only an app's ticket may
  connect without an `Origin`, and only to the `/api/v3` address.
- **An app's socket** closes when its sign-in is removed (the bus). The grant, the 7 days and the
  computer are looked at every minute, and so is the right to agents, from what this process last
  heard from the gateway. It lives 30 minutes: the next ticket asks the gateway (its answer is kept
  for a minute). Nothing is relayed after the server decides to close.
- **Connections** are limited to 32 per user and 16 per app sign-in, per process, apart from the
  streams.

## Approvals and agent settings

`lib/api/v3/agentApprovals.ts` and `agentSettings.ts`. **An answer here runs commands on a computer.**

- **One implementation.** `server/code/panel/approvals.ts` serves both interfaces. `replyPermission`
  is the only place that mints a relay ticket (ADR 0121), in the order mint, forward, revoke.
- **One item shape** for chats and agents (`approvalCardShape`). An agent's item is worded by what the
  agent cards use (`codeInboxCards.ts`, `approvalSummary.ts`, `approvalText.ts`, `withReviewNote`).
- **`POST /agents/approvals` reads the ask from the computer first** and forwards only a listed action
  of a listed ask. An accept carries in `content` a digest of the ask as listed (the tool call's
  tool, class, read-only flag, metadata, patterns, always, reviewer's note and secret fields, or the
  questions), compared with the ask as it is when answered. An accept of a changed ask, or without
  its digest, is `approval_changed`; a decline needs none. A relay ask also carries its
  ticket hash, and is approvable only while Cerea holds that unanswered ticket. When galopin could
  not list every folder, `GET /agents/approvals` says `complete: false`, and an answer to an ask
  that is not in the list is `upstream_error`, never `already_answered`. An ask a reviewer is
  deciding is not listed, so it cannot be answered. Answers to one ask run one at a time. This is stricter than the web's route, which forwards
  what it is given.
- **`alwaysCovers`** is everything galopin could scope an "always" to (`agent/permissions.go`,
  `alwaysPatterns`): never less than what is stored. A change there belongs in it.
- **An app's answer** is recorded in the audit rows that exist (relay approvals, a removed exception,
  saved profiles) with `appSignInId`. Other approvals leave no row in either interface.
- **`PATCH /agents/auto-approval`** writes what is sent over the settings as stored when saving, not
  as read before the gateway was asked. Saves of one user, the web's included, run one at a time.
  A model is checked against the catalogue when it differs from the stored one, and when the reviewer
  is turned on; turning it off and changing the kinds of request check nothing.
- **A save re-sends the per-kind map** to the sessions on Auto, in a queue of the user's own, apart
  from the one saves wait in: the computers end with the newest map, and no save waits on one to be
  stored.

## Files of a workspace

`/api/v3/workspaces/files*` and `/uploads` (entries in `workspaceFiles.ts`) share their gates, calls
and audit rows with the old routes (`server/code/panel/files.ts`, `upload.ts`). What a path may reach
is decided on the computer, by galopin.

- **Writes are against a revision.** `PUT` and `DELETE …/content` take `baseRevision`; `file_changed`
  answers `details.revision`, null when the file is gone.
- **A piece of an upload is bytes** (`PATCH /workspaces/uploads`), so its ids are in the query. The
  request hook lets `application/octet-stream` through for this one route. A piece at the wrong
  offset answers `conflict` with `details.received`, taken from the error's `details.received`. A
  galopin without it says the number only in words (`chunk offset N, expected M`).
- **galopin knows an upload by its id alone**, so `/api/v3` remembers in memory which workspace
  started it, and answers `not_found` for any other. Old and new upload calls do not mix.
- **One commit per upload.** Every finish waits on the same one, and its answer is kept for repeats.
  It is sent again only after a finish that got no answer. `DELETE` and `PATCH` answer `conflict`
  once it is sent, and `DELETE` also after a lost answer.
- **`as=image`** takes the type from the first bytes, not from the name.
- **The file events** close when the sign-in or app access ends, when the computer's link changes,
  and, at the next renewal (20 s), when the computer or the right to agents is gone. The right is
  read from what Cerea last heard from the gateway: no call is made with a stored token.

## Writing schemas

The builder (`document.ts`) fails on the first two and the last two of these, naming the entry.

- **Nullable** is for inline values only (`z.string().nullable()`, an inline object), published as
  `type: [T, "null"]`. A named schema or a union cannot be nullable: make the field optional.
  Apple's generator drops a property written as `anyOf` with `{type: "null"}`.
- **Recursive** schemas need `.meta({ id })`.
- **Names:** a named schema used in a request whose input form differs from its output form is
  published as `<id>Input` too.
- **Unions of objects** are `z.discriminatedUnion`, and every member has `.meta({ id })`. A plain
  union of objects would lose fields when the response is parsed.
- **No union of kinds that may grow in a response.** A generated client fails to decode the whole
  answer at a member it does not know, and there is no fallback form that both
  swift-openapi-generator (an `anyOf` around the `oneOf`) and openapi-generator (no `anyOf` in its
  Swift and Kotlin generators) accept. Publish one object with an open `type` and one optional field
  per kind, as `updateSchema` does (`events.ts`), and check the required ones on the server.

- Lists use `pageQuery` and `pageOf` (`pagination.ts`), with `encodeCursor` and `decodeCursor` on
  the server.
- A list the client can delete from pages by key (`pageByCreation`, `pageByKey`, `pageById` in
  `arrayPage.ts`): a cursor that counts positions skips items once earlier ones are gone. A list
  under a parent names it in the cursor's list name.
- A field that may gain values is `openEnum([...])`, not `z.enum`.
- A schema a zod transform or `z.custom` cannot describe in JSON Schema cannot be used.
- Discovery's `issuer` and sign-in's `iss` come from one function, `issuerFor` (`signIn.ts`).
  `signInInfo` there leaves the sign-in addresses out until `APP_SIGN_IN_BUILT` is true.
- Only `GET` of a public entry, and public writes, pass the login wall signed out. No answer under
  `/api/v3` carries cross-origin permission.
- The OAuth endpoints (`/api/v3/auth/*`) keep OAuth's own formats and their own handlers. Their
  entries (`auth.ts`, `oauth: true`) only describe them: a form-encoded body, RFC 6749 errors, no
  authentication. `appContract.spec.ts` checks the real answers against the published schemas.
- Every entry with `access: "user"` publishes what an app's token can be refused with
  (`invalid_token`, `reauth_required`, `unavailable`) from `document.ts`; an entry lists none of
  them.
- An app sends no token to a public address (discovery, `openapi.json`). One that is sent is checked
  all the same, so those entries publish its refusals too. The two OAuth routes skip the bearer
  check.

Reading a chat's messages and following a reply: [public-api-stream.md](public-api-stream.md).
Sending, stopping and waking: [public-api-send.md](public-api-send.md).

## Compatibility

Allowed within `v3`: new endpoints, new optional inputs, new response fields, new event kinds, new
error codes, new values of an open enum. Clients ignore what they do not know. Anything else needs
`/api/v4` beside `v3`, for the areas that change.

`v3` is `preview` (`API_STATUS` in `version.ts`): breaking changes are possible and are listed in
the release notes. Once it says `stable`, a replaced endpoint keeps working for at least 6 months.

CI runs `scripts/api-compat.sh` (job `api-compat`), which compares the committed file with the latest release tag's:

- `oasdiff breaking` for requests and responses;
- `eventCompat.ts` for the events of streams, which oasdiff does not see;
- `API_REVISION` must be higher than the release's once the contract differs from it. One raise
  per release is enough.

Breaking changes are warnings while the status is `preview` and fail the build once it is `stable`.
A tag without the file is skipped. The script leaves the clone it runs in as it was.

`scripts/release/api-assets.sh` attaches the file to each release (`release.sh` runs it).
Documents, previews and new versions of files: [public-api-files.md](public-api-files.md).
