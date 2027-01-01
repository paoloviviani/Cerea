# Cerea browser extension

A Chrome and Edge extension (Manifest V3) that connects this browser to Cerea, so that a
conversation can drive web pages in one tab group titled "Cerea". The protocol is
[agent/PROTOCOL.md §10.9](../agent/PROTOCOL.md); the decisions are in ADR 0149.

There is no build step and there are no runtime dependencies: the folder is what Chrome loads.

## Load it

Users download it from their Cerea (Resources, Local connectors): the server zips this folder, without
`test/`, `tsconfig.json` and this file (`src/lib/server/browser/extensionZip.ts`). A new file must
match a pattern there, and `extensionZip.spec.ts` fails if one does not. From a checkout:

1. Open `chrome://extensions` (or `edge://extensions`) and turn on developer mode.
2. Choose "Load unpacked" and pick this folder.
3. Click the Cerea icon in the toolbar, enter the address of your Cerea, and sign in.

It needs Chrome or Edge 125 or newer: cross-origin frames use the debugger's child sessions.

The version in `manifest.json` is the version of the root `package.json`. At a release
`kit/tools/pin --cerea X.Y.Z` writes it, and a server test fails when the two differ.

## Layout

| Path                   | What                                                    |
| ---------------------- | ------------------------------------------------------- |
| `background.js`, `sw/` | The service worker: sign-in, link, tab group, debugger  |
| `sw/policy.js`         | What the server may ask of a tab, and which tabs at all |
| `panel.*`              | The side panel                                          |
| `shared/`              | Address rules used by both                              |
| `test/`                | Unit and end-to-end tests (not part of the extension)   |

## Limits

- Only tabs in the Cerea group are attached, never one on the origin of Cerea or of the identity
  provider. A tab that goes there is let go as soon as the extension sees it, and Cerea cannot plant
  a script that would run there. Script runs only in a page Chrome has already reported, so it
  cannot follow a tab onto such a page. The one gap: a click or key press already on its way when
  the page changes can reach the new page, because Chrome cannot tie input to a document. Cerea's
  own pages are also blocked from loading in an attached tab; the identity provider's are not.
- Each allowed debugger command keeps only the parameters the extension knows. Dragged files,
  scripts for new pages, pasting (Ctrl+V, Shift+Insert, the macOS paste command) and the middle
  mouse button (which pastes on Linux) are refused: they would reach the user's files or clipboard.
  This covers what the extension is asked to press, not what a page may do by itself: on a site the
  user has already let read the clipboard, a script of the page (one Cerea runs included) can read
  it.
- The browser can take back the access to Cerea or the identity provider (site access "On click").
  The extension then does not renew the sign-in, and the side panel asks to allow access again.
- **Cancel** on the debugging bar stops the extension until **Resume** in the side panel, a new
  sign-in or a browser restart. Meanwhile every `browser` `open` is answered with `closed`.
- The machine id is kept for the same user (the access token's `sub`) at the same Cerea and issuer.
  An opaque access token gets a new id at every sign-in.
- A tab or window that a page in the group opens joins the group (the `webNavigation` permission
  says which page opened it). A tab you open yourself does not, not even with Ctrl+T or
  Alt+Enter in the address bar while a group tab is in front.
- A file input opens no file chooser, and files cannot be set on it.
- Cookie and authorization headers are removed from the network events sent to Cerea.
- Dragging (`browser_drag`) times out on a page that holds a frame of another site. The browser
  stays usable, and dragging works again on a page without one.

## Test

From the repository root, after `npm ci`:

```bash
npm ci --prefix extension/test                    # TypeScript and the Chrome types
extension/test/node_modules/.bin/tsc -p extension/tsconfig.json
node --test extension/test/unit/*.test.js
node --experimental-strip-types --test --test-concurrency=1 extension/test/e2e/extension.test.mjs
```

The end-to-end test loads the extension into Chromium (`CHROMIUM_PATH`, else
`/opt/pw-browsers/chromium`, else Playwright's own) and drives it with the pinned
`@playwright/mcp`, which it installs into `test/.pwmcp` from the lockfile in
`agent/internal/pwmcp` (or uses `PWMCP_DIR`). The identity provider and Cerea are stand-ins.
The test copy of the extension is granted the hosts of the test up front, because a test cannot
answer Chrome's permission prompt.

The test of **Cancel** sends the detach event itself, because a test cannot press the button on
the browser's debugging bar. Before a release that changes what Cancel does, check once by hand:
start a browser task, press **Cancel** on the bar, and see that the extension stops until
**Resume**.

Set `SCREENSHOT_DIR` to keep pictures of the panel, `HEADED=1` to watch, `TRACE_CALLS=1` or
`TRACE_CDP=1` to see the traffic.
