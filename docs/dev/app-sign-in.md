# Sign-in for native apps (ADR 0169, sections 5 and 6)

Cerea issues its own tokens to native apps on top of the web sign-in. The identity provider's
tokens never reach an app. Code: `src/lib/server/appSignIn/`, `src/routes/app-sign-in/`,
`src/routes/api/v3/auth/`.

## The flow

1. The app opens `/app-sign-in` in the user's browser: `response_type=code`, `client_id` (the name
   it calls itself), `device_name`, `redirect_uri`, `state`, `code_challenge`,
   `code_challenge_method=S256`, optional `max_age` and `sign_in_id`.
2. A signed-out user signs in first and comes back with the query intact.
3. The consent page is shown every time. Allow sends `code` and `state` to `redirect_uri`, Cancel
   sends `error=access_denied`. Both redirects carry `iss` (RFC 9207): the instance's public origin
   (`PUBLIC_ORIGIN`, else the request's) plus base path, no trailing slash. The app must
   refuse the answer unless it equals `issuer` from discovery (server mix-up).

   That check needs one before it: right after discovery, the app refuses a server whose `issuer`
   is not the address it asked, base path included (RFC 8414, section 3.3). Otherwise a hostile
   server names an honest one as its issuer, sends the browser there, and is given the honest
   server's code and the PKCE verifier. So an app connects only by the server's public address
   (`PUBLIC_ORIGIN`), not by another name for the same server.

   What a user types is normalised before discovery, and the result is used both for the request
   and for the comparison: parse it as a URL (https when it has no scheme); put the host in lower
   case and punycode; drop the default port, the query, the fragment and trailing slashes; keep the
   base path. `serverAddress` in `tests/native-client.ts` does this. A redirect from http to https
   does not count as the same address: asked with `http://`, a server whose issuer is `https://`
   is refused.

4. `POST /api/v3/auth/token` (form-encoded) exchanges the code (`authorization_code`,
   `code_verifier`) and later rotates (`refresh_token`). The answer also has `sign_in_id`.
   A refresh, and a renewal (`sign_in_id` on the sign-in page), must send the same `client_id` as
   the first sign-in: another one is `invalid_grant` for a refresh and an unknown id for a renewal.
5. `POST /api/v3/auth/revoke` (RFC 7009) ends the sign-in of either token.

Both answer an unexpected failure (the database, say) with 503 `temporarily_unavailable` and
`Retry-After`. After one on a refresh the app does not know whether the token was rotated: it sends
the same refresh token again, within the 30 s under Rotation below. Later than that, a rotated
token counts as reused and ends the sign-in. A code is different: it may be spent, so the repeat of
an exchange can be `invalid_grant`, and the app starts the sign-in again.

Written by hand: `@node-oauth/oauth2-server` revokes the old refresh token and saves the new one as
two calls with no link between them, so it can neither rotate atomically nor tell a retry from
reuse, and it takes only printable ASCII as `client_id`.

A request that is good but cannot go on gets a page that says why, with a button back to the app.
Nothing is sent until the user presses it. The answer has `state`, `iss` and:

- `error=access_denied`: the sign-in could not be made recent enough for `max_age`, or it cannot
  give the lasting access apps need;
- `error=invalid_request` with `error_description=unknown_sign_in_id`: `sign_in_id` names no
  sign-in of this user and app (another user's answers the same). The app starts over without it.

A bad request (return address, PKCE, names, other parameters), a stale form or too many tries send
the app nothing.

## Rules

- **Redirect address**: `http://127.0.0.1:<port>/…`, `http://[::1]:<port>/…`, or a private scheme
  with a dot (`com.example.app:/…`). Nothing else, `localhost` included. A request with a bad
  address or without S256 shows an error page and is never redirected; so is any other bad
  parameter.
- **Names** are what the app says: at most 64 characters, at least one letter or digit, no
  control, bidirectional, invisible or blank-drawn ones, at most three stacked combining marks in a
  row. The page marks both names as given by the app and not verified.
- **The page**: never framed (also with `ALLOW_IFRAME=true`), `no-store`, no script; the decision
  needs a matching `Origin` and a one-time value bound to the web session. It is
  `Cross-Origin-Opener-Policy: same-origin` and
  `Referrer-Policy: same-origin` (under `no-referrer` a browser sends `Origin: null` with the form)
  and the redirect to the app is `no-referrer`. A client-side navigation reloads the address so the
  headers apply.
- **Codes**: 256 random bits, stored hashed, 60 s, single use, bound to client_id, redirect_uri,
  challenge, user and auth_time. A second use ends the sign-in the first one made.
- **Tokens**: `cerea_at_…` (15 minutes) and `cerea_rt_…`, stored as sha256 only.
- **Rotation**: every refresh, by conditional update. The previous refresh token, within 30 s of
  the rotation and while the new pair is unused, gets another pair. Any other spent token of the
  family ends the sign-in. An app must refresh one request at a time.
- **End**: removed in Settings, revoked, unused for 30 days, past its bound, the account merged or
  erased, or refused by the gateway. The longest unused is ended above 50 per user. An end a token
  asks for (reuse, revocation) applies only while the row holds that token's family or hash, so it
  cannot end a renewal.

## A bearer request

`hooks/handle.ts` reads `Authorization: Bearer` under `/api/v3/` only. The cookie is then ignored
and none is set. `locals`: `user`, `sessionId = "app:<id>"`, the sign-in's `authTime`,
`isAdmin: false`, the gateway `token` from the background grant, and `appSignIn`. A bad token is a
401 and never falls back to the session; so is an app token under another scheme than Bearer, and
an app token outside `/api/v3/`.

The gateway's account checks run at most once a minute, as for sessions (503 when it cannot be
reached). Deactivation is seen only through them, so it applies where `USE_USER_TOKEN` is set.

A refusal does not end the sign-in at once: a web login may have just replaced and revoked the
token that was sent, and the answer is cached per sign-in. The grant is read again under its lock
and the gateway asked again with the current token; only a refusal of the current, unexpired token
ends the sign-in, anything else is a 503.

Step-up is the route's job: check `locals.authTime` and answer `reauth_required`. The age the app
must ask for comes in `WWW-Authenticate` (`error="insufficient_user_authentication",
max_age="<seconds>"`, RFC 9470). The app then opens `/app-sign-in?max_age=…&sign_in_id=…`, which
forces the provider to authenticate again if `auth_time` is older (under 60 seconds counts as 60),
and the new code replaces that sign-in's tokens.

## The grant a sign-in was made over

A sign-in that is not bounded works only with the background grant the user had when they allowed
it. `scheduleGrants.generation` is a random id minted when the grant row is made (and when a row
could no longer be opened): refreshes and later logins keep it, a grant dropped (refused, subject
changed, merged) and made again has a new one, and "Stop background access" in Settings replaces
it. The consent click copies it to the code, the exchange to the sign-in. A bearer request with
another grant, or none, is `reauth_required` with `max_age="0"`, as is a grant the provider
refuses; a refresh over another grant, or none, is `invalid_grant`. The sign-in is not
ended: the user signs in again and the app renews it. Rows from before the id have none, and match
a sign-in that has none. There is no migration.

Bearer requests read the grant without the per-user lock while its cached access token has enough
life left, and wait at most 3 s for another refresh. A token with a few seconds left is still used
when it cannot be refreshed now (lock busy, provider unreachable or failing); without one the answer
is 503. A grant that cannot be opened (`CHAT_SECRET_KEY` changed) counts as missing for apps and the
consent page, until a web login replaces it.

## Rate limits

Per address and per user, per process; an IPv6 address is counted as its /64. Behind a proxy set
`ADDRESS_HEADER` (and `XFF_DEPTH`), or every user shares the proxy's address and its limit.

The token and revoke endpoints (also the cloud environments' two) read at most 16 KB of a body,
whatever `Content-Length` says.

## Without a background grant

No refresh token from the provider, or no `CHAT_SECRET_KEY`: the sign-in lasts only as long as
the web session's gateway token (`boundUntil`), and its requests carry no gateway token. Where
each user's own token is needed (`USE_USER_TOKEN`), consent is refused: the token is not kept for
later use.

## Accounts

A merge or an erasure **ends** the sign-ins of the account that goes away (`appSignIns` and
`appSignInRequests` in `identity/userKeyedCollections.ts`); they are not moved to the surviving
account.

Ending a sign-in also removes the files it uploaded that no message took
([uploads.md](uploads.md)).

## Streams

`onAppSignInEnded(id, cb)` (`appSignIn/ended.ts`) tells a long-lived response or socket to close.
Anything that stays open for an app must use it.
