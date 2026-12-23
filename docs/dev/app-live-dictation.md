# Live dictation for an app (not built)

`/api/transcribe/live` (`liveTranscriptionProxy.ts`, ADR 0146) takes only the web session: it
requires an `Origin` header and reads the cookie. An app has neither. `POST /api/v3/transcriptions`
covers dictation from a finished recording. For the live mode an app needs:

1. **A place in the contract.** A path under `/api/v3` (such as `/api/v3/transcriptions/live`),
   added to the upgrade lists of the server entry and of `vite.config.ts`, and its messages written
   down with recorded examples, as for terminals (ADR 0169, section 12). The messages are the ones
   in `types/liveTranscription.ts`: pcm16 mono 24 kHz, `append`, `commit`, `clear` and
   `pystino.session.end`.
2. **The token on the upgrade.** `Authorization: Bearer` with the access token, which native
   WebSocket clients can set (`URLSessionWebSocketTask` can). Never in the address. A browser
   cannot set this header, so the web keeps the cookie and its `Origin` check. With a bearer
   header, cookies are not read; an `Origin` that is present must still match.
3. **The same checks as a request.** Upgrades never reach the request hook, so the proxy would
   call `authenticateApp` (`appSignIn/bearer.ts`) itself, which also gives the gateway token from
   the user's background grant and refuses a sign-in that has none. Its refusals become the HTTP
   answer of the upgrade, as `problem+json`.
4. **Ending with the sign-in.** Subscribe to `app-sign-in:ended:<id>` on the bus and close the
   socket. The access token is checked when the socket opens only: it lasts 15 minutes and a
   session up to 31.
5. **Limits.** A cap on open sockets per user and per sign-in. Today only the gateway limits them.
6. **The feature.** `me.features.liveTranscription` already says whether the user's model has a
   live mode.

A single-use ticket, as terminals use, is the other way. It is needed only for a client that cannot
set headers.
