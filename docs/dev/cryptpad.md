# CryptPad as the Office editor (spike, 2026-12-07)

Draft only. CryptPad (AGPL-3.0, a separate service, never bundled) runs the Euro-Office editors and its
WebAssembly converter in the browser. Cerea hands it the file through `cryptpad-api.js` (MIT).

| Variable                   | Meaning                                                                                         |
| -------------------------- | ----------------------------------------------------------------------------------------------- |
| `CHAT_CRYPTPAD_URL`        | CryptPad's main origin as browsers reach it. Empty = off. Takes precedence over Euro-Office.    |
| `CHAT_CRYPTPAD_KEY_SECRET` | Secret the session keys are derived from (`CHAT_SECRET_KEY` when unset), 16 characters or more. |

## How it works

- `POST /conversation/<id>/cryptpad` returns the script URL, a derived session key
  (`HMAC(secret, conversation, file, version hash)`: nothing is stored per session) and Cerea's own file link.
  Only the newest version of the owner's file opens; older versions use the preview.
- CryptPad calls `onSave` with the whole file every 5 s while it changes. The page posts it to
  `.../cryptpad/save`: it replaces the file's **working copy** (collection `cryptpadWorkingCopies`), not a version.
- The working copy becomes a version (`tool: euro_office`, derived from the opened version) when the pane
  closes the editor (`.../cryptpad/commit`) and when the model runs `doc_read`, `doc_outline` or `doc_edit`
  on the file (`commitWorkingCopy` in `documentTools`). Staleness of what the model reads: at most the
  autosave interval (5 s) plus CryptPad's own debounce; edits typed after the last autosave are not seen.
- A new version (model edit, restore) has a new key, so the pane reloads onto it (or offers a banner when
  there are unsaved changes), as with Euro-Office.
- Key lost (secret rotated): the pad is recreated from the working copy of that version, else from the stored version.

## Deployment

CryptPad needs two origins (main + sandbox) and TLS on both; the integration also needs
`enableEmbedding` (admin decree `ENABLE_EMBEDDING`) so Cerea's page may frame `/integration/`.
Same-origin mode (both set to one hostname) runs but removes the sandbox's isolation: test only.
The editor package must be our copy without the Microsoft Arial and Calibri fonts (see the report).
