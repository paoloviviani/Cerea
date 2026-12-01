# ADR 0126 (draft): the /api content-type gate accepts octet-stream on the upload-chunk route only

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0126-upload-chunk-content-type.md` by the
  owner, like `adr-0122-desktop-direct-browser.md`. Fix in PR #422 (issue #415). Narrows an
  exemption into the CSRF content-type gate in `src/lib/server/hooks/handle.ts`.

## Context

`handleRequest` has a content-type gate, and it is a CSRF defence. A request under `/api/` that
has a body must say `application/json` or `multipart/form-data`. Any other type gets 415. A
cross-site page can send a no-cors `fetch` with a typeless `Blob` body. That needs no preflight,
carries no `Origin` header the form check demands, and would arrive with the user's cookie. The
gate stops it, because the request has no type Cerea accepts.

One route is exempt: `RAW_BODY_API_PATHS` holds only `/api/transcribe`, which takes the clip's own
audio MIME type.

The code panel's chunked file upload (`uploadWorkspaceFile` in `src/lib/codeApi.ts`, added in #273)
sends each chunk as raw bytes with `content-type: application/octet-stream`. It posts to
`<base>/api/v2/code/v1/workspaces/<id>/files/upload/chunk`. The gate refused every chunk with 415,
so no upload worked (#415).

## Decision

The gate accepts `application/octet-stream` when all three hold:

1. the path matches `^<base>/api/v2/code/v1/workspaces/<id>/files/upload/chunk$`, anchored at both
   ends, with `<base>` escaped;
2. the method is `POST`;
3. the content type is exactly `application/octet-stream`.

Every other case is unchanged. A typeless body on the chunk path is still refused. So is any other
type on that path, and `octet-stream` on any other `/api` path.

### Why this is safe

- `application/octet-stream` is not a CORS-safelisted request content type. The safelist is
  `application/x-www-form-urlencoded`, `multipart/form-data` and `text/plain`. A cross-site page
  that sets `octet-stream` forces a preflight. The CORS headers set at the end of `handleRequest`
  name only `PUBLIC_ORIGIN`'s origin as allowed. A foreign origin gets no grant, so the browser
  never sends the real request. The exceptions are `dev` mode, requests with no `Origin` header, and a
  page whose origin is on localhost: those get `Access-Control-Allow-Origin: *`, and a browser does
  not send cookies on a credentialed request to `*`. The property the gate protects (no
  cross-site request with a body gets through without a preflight) holds on this route. The new tests do
  not send a real preflight; this reasoning comes from reading the code.
- A no-cors request can only send a safelisted type or no type. Both are still refused on the
  chunk path.
- The route has its own auth after the gate. `POST` in
  `src/routes/api/v2/code/[...path]/+server.ts` calls `requireCodeAgents` first (a logged-in user,
  coding agents switched on, allowed for the account). Then `getPairedDevice` scopes the call to a
  paired device owned by that user. Then `requireFileWriteAllowed` checks the explorer and
  write switches, the machine's `--no-files` and file-write policy and its capability, and the
  machine must report `fileUpload`. A chunk also needs an `uploadId` from `begin`, and is capped
  at 16 MiB.
- The anchored match is the main limit on blast radius. Without the anchor, a prefix or
  substring match would also open `/api/v2/code/v1/workspaces/<id>/files/upload/chunk/<more>` and
  look-alike paths, and any route whose path merely contained the string. With it, the one
  exemption is one fixed route shape. The other `upload` phases (`begin`, `commit`, `abort`) still
  need JSON.
- The method check keeps the exemption to `POST`. Other write methods on the same path stay
  refused.

### Tests

`src/lib/server/hooks/handle.uploadChunk.spec.ts` covers four cases. `octet-stream` passes on the
chunk path. It is refused on another `/api` path. A typeless body on the chunk path is refused.
Another type (`text/plain`) on the chunk path is refused.

## Consequences

- The code panel's file upload works again.
- The gate has a second, narrow exemption. It is a path, method and type triple, not an entry in
  `RAW_BODY_API_PATHS`, so the type check still runs on that route.
- If the upload route moves or is renamed, the regex in `handle.ts` must move with it. A missed
  update fails closed: uploads get 415 again, nothing is opened.
- Any new route that takes raw bytes needs its own explicit entry and its own reasoning. This
  ADR does not open a pattern for them.

## Alternatives considered

- **Send the chunk as `multipart/form-data`.** No gate change. It costs a body re-encode on every
  chunk, on the client and again on the server, for up to 200 MiB per file. The route then
  parses the form and base64-encodes the bytes again for the machine link. It adds work to buy
  nothing the narrow exemption does not already give.
- **Allow `application/octet-stream` everywhere under `/api`.** One line, and it would work.
  Rejected as too wide. Every present and future route would accept a type the gate does not trust by
  default, and each would need its own CSRF audit. The gate is useful because the list of accepted
  types is short and the exceptions are named.
- **Add the chunk path to `RAW_BODY_API_PATHS`.** That skips the type check entirely, so a typeless
  body (which no-cors can send) would pass on that route. Rejected: the exemption keeps checking
  the type.
