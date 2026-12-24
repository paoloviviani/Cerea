# Reading web pages (headless browser)

!!! info "For administrators"

    How the chat reads a web address, and the optional headless browser for pages that need
    JavaScript. For the assistant acting in a browser, see [browser use](browser-use.md).

When a user pastes a link or asks the assistant to read a page, the chat fetches it. Without a
headless browser it reads what the server sends, which is nothing useful for pages that stay empty
until JavaScript runs. With one, those pages are rendered and read as a user would see them.

## How a page is read

1. **Directly first**, over HTTPS. The result is used if it is a real page: enough readable text,
   and not a cookie notice, a consent redirect or an empty JavaScript shell.
2. **The browser as a fallback**, if one is deployed, when the direct result is thin or the fetch
   fails (a bot wall, a timeout). If the browser is down, you get the direct result or its error.

Only HTML is ever rendered. A PDF, Word, Excel, PowerPoint or epub address is fetched as a file and
read by the same document reader as an attachment, billed to and access-checked for the user. RSS and
Atom feeds come back as a list of up to 100 items. A picture (JPEG, PNG, GIF, WebP or AVIF, up to
10 MB) is saved as a file of the chat. Internal addresses are refused, including in the
browser's own requests and redirects.

The assistant can also ask for a rendered read (`render`) when a page looks incomplete. That option is
offered only while the browser answers.

Limits users hit:

- Long pages and documents arrive in chunks of about 24,000 characters, and the assistant reads on.
- Each reply has a limit of 20 fetches. Reading on in the same page does not count.
- When a page shows a cookie or "pay or accept" wall that cannot be passed, the assistant is told so
  and does not treat the wall as the article.
- With a page's text the assistant gets up to 40 of its links and 20 of its pictures, as addresses.
  Each picture it fetches counts as one of the 20 fetches.
- CAPTCHAs, accounts and subscriptions are not passed.

The browser rejects cookie notices where it recognises them, and removes overlays that remain.

## Turning it on

In the [deploy kit](deploy-kit.md), add the `fetch` profile. The `enterprise` preset includes it. For
another preset:

```bash
./configure --fetch && docker compose up -d
```

`./configure --no-fetch` removes it. It runs one Chromium service on port 3000 of the compose network,
and `./configure` sets `PLAYWRIGHT_WS_ENDPOINT` (`ws://playwright:3000/`) for the chat. The browser is
used whenever that variable is set. There is no other switch.

**Administration**, **Web**, **Fetching** shows its state: reachable, unreachable (still starting,
stopped or a wrong address) or not configured (the profile is off).

The same service makes the PDF of a [slide deck](artifacts.md) when the document converter (the
`office` profile) is not running. Without either, the PDF button opens a print tab in the user's
browser. It also draws the diagrams in a document's Word and PDF export.

## Never publish it

!!! danger "The browser service has no authentication"

    It has no token, no password and no TLS. Anyone who can reach its WebSocket can drive a real
    browser, read the container's files through `file://` and reach the other services on its
    network. A reverse proxy in front does not help, because there is no credential to check.

So the service has no `ports:`, and must never get one. To debug from the host, publish it on
loopback only, and temporarily:

```bash
docker compose run --rm --publish 127.0.0.1:3000:3000 playwright
```

## How it is boxed in

The browser opens pages a model was pointed at, with JavaScript on, so the kit treats it as the part
of the stack most likely to meet hostile code:

- It is on its own `fetch` network, shared with the chat only: it cannot reach the database, the
  gateway or the sign-in service.
- Chromium's sandbox is on, and a client cannot turn it off. The kit ships the seccomp profile it
  needs, so the host needs no change.
- The service runs as an unprivileged user on a read-only filesystem, with no capability except the
  one the sandbox needs, and with memory (`PLAYWRIGHT_MEM_LIMIT`), CPU (`PLAYWRIGHT_CPUS`) and process
  limits.
- `PLAYWRIGHT_SANDBOX=off` in `.env` starts Chromium **without** its sandbox, for a host where user
  namespaces are off. `./configure` warns while it is set.

## Keep the versions matched

The service and the chat must use the same **minor** version of Playwright, or the connection is
refused (`428 Precondition Required … Playwright version mismatch`). The kit sets
`PLAYWRIGHT_VERSION` to match the chat. If you change it, change both together.

The browser fetches its Playwright package from npm when it starts, so a registry outage makes the
service fail to start.

## Cost

| Item          | About                                             |
| ------------- | ------------------------------------------------- |
| Image on disk | 3.5 GB                                            |
| Idle memory   | 190 MiB                                           |
| Rendering     | 180 MiB more for each page at once, then released |

This is why it is optional.
