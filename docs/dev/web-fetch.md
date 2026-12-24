# Web fetch and the headless renderer

User docs: `docs/browser.md`. Code: `src/lib/server/fetching/`, `textGeneration/builtinTools/webFetchTool.ts`.

## Reading a page

- A direct result is "real" (`pageQuality.ts`) when it has at least 600 characters of readable text
  (all of the page's text, not only what Readability picks, so a homepage of headlines counts), is not
  cookie-notice wording, a known consent redirect (`consent.google.com`, `consent.yahoo.com`) or an
  empty JavaScript shell. When the renderer's last health check (cached 30 s) failed, the browser step
  is skipped rather than waited for. Pasted and attached URLs follow the same rule; if rendering fails
  the page as sent is used. Documents, feeds and non-HTML are never rendered.
- A redirect hop in the browser is checked as it is announced (the page is closed and discarded);
  service workers are blocked. `FETCH_BACKEND` is ignored, with one warning at boot.
- Text is kept for the turn, so a read-on with `offset` neither fetches nor extracts again and does not
  count against the fetch limit. A forced `render` is cached apart from a direct read.
- 403/404/410 retries once with the trailing slash toggled (never on a bare site address); the result
  says which address answered, and an approved address covers the toggled spelling. A page that
  advertises a feed gets up to three feed addresses appended.

## Pictures

- An address whose **bytes** are a PNG, JPEG, GIF, WebP or AVIF comes back as `FetchedPage.picture`
  (`bytes.ts`), over the same guard, 10 MB cap, approval and per-turn limit as a page. SVG stays text.
- `builtinTools/fetchedPicture.ts` stores the bytes unchanged with `storeDeliverable` (tool
  `web_fetch`) and the result names the file. The name is the address's last part reduced to letters,
  digits and `._-`, with the extension of the real format. Another picture of the same name gets `-2`,
  `-3`: never a version of the first (ADR 0135 would keep only the last of a turn). Naming and storing
  run one at a time per chat.
- An approved call stores it on resume (`resumeElicitation.ts` passes the `owner`). A sub-agent has no
  chat to keep files in and is told to pass the address on. `from_url` of the knowledge tools refuses it.
- The document service takes PNG, JPEG and GIF only, so `loadImages` (`documentTools.ts`) redraws WebP
  and AVIF as JPEG, or PNG with transparency, on the way there. The stored file keeps its format.
- A page's text starts with its main pictures (`pictures.ts`, alt text or caption and address), so that a
  long page gives them with its first chunk, and ends with its main links. Pictures are found under
  `src`, the usual lazy-loading attributes or `srcset`; logos, avatars, icons and anything declared under
  100 px are left out. A link from the list asks for approval like any address the user did not supply.
- A listed **picture** does not ask (ADR 0075, amendment of 2026-12-24). `performFetch` returns the
  addresses it listed, never parsed back out of the text, which a page can write as it likes. They join
  `listedPictures`, a set the gate (`webFetchNeedsApproval`) and the tool share, and are stored with the
  page (`webFetchCache.pictures`), so they hold in later messages for as long as the page is kept (7 days,
  the chat's last 20 pages; with `CHAT_WEBFETCH_CACHE_DAYS=0`, for the turn only). The match is exact: no
  other query, no slash toggled.
- That clears a picture only, read with one plain request (`directOnly`: no browser, no second spelling).
  Anything else the address gives is withheld (`pictureOnly`), the address leaves the set and the stored
  page (`notPictures`), and it asks while the page is kept, with a card that says it is not a picture. A
  sub-agent is refused it, unless the reviewer allows it (Auto). A redirect is followed like any fetch's;
  its target is not cleared for a fetch of its own.
- A sub-agent's page reads follow the chat's rule. On Auto its loop puts to the reviewer what the chat's
  gate would (`BuiltinTool.needsReview`), and refuses what the reviewer does not allow: no card.
- Also read without asking: addresses the user wrote, with or without `https://` (`webAddress.ts`; a bare
  name that looks like a file, such as `notes.md`, is not one), results of this chat's searches, and pages
  it was already allowed to read, so reading on in a long page never asks again. The last two are kept on
  the conversation (`readableAddresses`, the latest 500), written by the tools from their own results. The
  match is exact, but for the trailing slash. `http://` and bare addresses are read as `https://`.
- The approval card names the site, shows the whole address and says why it asks (`approvalSummary.ts`,
  `webReadSummary`). "Picture" there is a guess from the address's ending.
- `parseContent` (`links.ts`) drops elements whose class or id names page furniture, but never `<body>`
  or what holds `<main>`: themes write `sidebar-right` on them.

## Cookie notices (`consent.ts`)

At most about five seconds; a failure never fails the fetch. DuckDuckGo autoconsent (MPL-2.0,
unmodified, pinned) is injected into every frame with `addInitScript`, answered through
`exposeBinding` (works over the remote connection), set to reject, cosmetic rules off. Google and
YouTube get the `SOCS=CAE=` cookie (rejected state). A fixed or sticky high-`z-index` layer with consent
wording is removed, never one holding `<article>`, `<main>` or long text, and scroll lock is released.
No generic "click Reject" step. The debug line `fetch_consent_step` says what acted. A text that still
reads as a wall is returned as a wall with its first few hundred characters, not as the article.

## The service

- It runs `launch-server` with `kit/playwright/sandbox-on.json` (or `-off`), not `run-server`:
  Playwright passes `--no-sandbox` unless told otherwise, `run-server` leaves that to the client, and
  honouring it needs `--unsafe`, which also lets a client set `args` and `executablePath`. One Chromium
  is shared, a context per fetch; if it crashes the server exits and Docker restarts it.
- The sandbox needs user namespaces: `kit/seccomp/playwright.json` (Playwright's profile, see
  `kit/seccomp/NOTICE.md`; bump it with the version) plus `SYS_CHROOT` for its final chroot, run as
  `pwuser` with no effective capabilities and `no-new-privileges`, so no `CAP_SYS_ADMIN`.
- `shm_size: 1gb`: the 64 MB default crashes heavy tabs with `SIGBUS`.
- The image has the browsers but not the npm package, which `npx` fetches at start (tmpfs cache).
- Server and client must agree on the minor version (`PLAYWRIGHT_VERSION`, `package.json`).
- The slides PDF hands the deck to the browser as a page it never fetches; every other request is
  refused, with size and time limits and two at once.
