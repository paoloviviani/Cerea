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
   sends `error=access_denied`.
4. `POST /api/v3/auth/token` (form-encoded) exchanges the code (`authorization_code`,
   `code_verifier`) and later rotates (`refresh_token`). The answer also has `sign_in_id`.
5. `POST /api/v3/auth/revoke` (RFC 7009) ends the sign-in of either token.

Written by hand: `@node-oauth/oauth2-server` revokes the old refresh token and saves the new one as
two calls with no link between them, so it can neither rotate atomically nor tell a retry from
reuse, and it takes only printable ASCII as `client_id`.

## Rules

- **Redirect address**: `http://127.0.0.1:<port>/…`, `http://[::1]:<port>/…`, or a private scheme
  with a dot (`com.example.app:/…`). Nothing else, `localhost` included. A request with a bad
  address or without S256 shows an error page and is never redirected; so is any other bad
  parameter.
- **Names** are what the app says: at most 64 characters, no control, bidirectional or invisible
  ones. The page marks the app name as not verified.
- **The page**: never framed (also with `ALLOW_IFRAME=true`), `no-store`, no script; the decision
  needs a matching `Origin` and a one-time value bound to the web session. It is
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
  erased, or refused by the gateway. The longest unused is ended above 50 per user.

## A bearer request

`hooks/handle.ts` reads `Authorization: Bearer` under `/api/v3/` only. The cookie is then ignored
and none is set. `locals`: `user`, `sessionId = "app:<id>"`, the sign-in's `authTime`,
`isAdmin: false`, the gateway `token` from the background grant, and `appSignIn`. A bad token is a
401 and never falls back to the session; an app token outside `/api/v3/` is a 401.

The gateway's account checks run at most once a minute, as for sessions (503 when it cannot be
reached). Deactivation is seen only through them, so it applies where `USE_USER_TOKEN` is set.

Step-up is the route's job: check `locals.authTime` and answer `reauth_required`. The app then
opens `/app-sign-in?max_age=…&sign_in_id=…`, which forces the provider to authenticate again if
`auth_time` is older, and the new code replaces that sign-in's tokens.

## Without a background grant

No refresh token from the provider, or no `CHAT_SECRET_KEY`: the sign-in lasts only as long as
the web session's gateway token (`boundUntil`), and its requests carry no gateway token. Where
each user's own token is needed (`USE_USER_TOKEN`), consent is refused: the token is not kept for
later use.

## Accounts

A merge or an erasure **ends** the sign-ins of the account that goes away (`appSignIns` and
`appSignInRequests` in `identity/userKeyedCollections.ts`); they are not moved to the surviving
account.

## Streams

`onAppSignInEnded(id, cb)` (`appSignIn/ended.ts`) tells a long-lived response or socket to close.
Anything that stays open for an app must use it.
