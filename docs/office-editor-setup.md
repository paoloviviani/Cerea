# Setting up the Office editor

!!! info "For administrators"

    Connecting an Office editor, so Word, Excel and PowerPoint files open in the side pane. What users
    get: [Office editor](office-editor.md).

Cerea uses a [Euro-Office](https://github.com/Euro-Office) Document Server (or any Euro-Office or
ONLYOFFICE-compatible one), talking to it directly with a URL and a shared secret. Euro-Office is
AGPL-3.0 software and runs as its own service: Cerea does not bundle or modify it, and Cerea's page loads
the editor script from that server. With nothing configured, files keep their previews.

|                  | The kit runs it                            | Your own server                            |
| ---------------- | ------------------------------------------ | ------------------------------------------ |
| You run          | `./configure --office-editor bundled`      | `./configure --office-editor existing ...` |
| The server is    | a container beside Cerea, behind its proxy | one you already have                       |
| Resources        | image 4.2 GB, up to 3 GB RAM and 2 CPUs    | yours                                      |
| Settings written | all four, and a secret                     | the ones you give                          |

## The reference set-up: the kit runs it

The `euro-office` profile runs a pinned server version under `/office` on Cerea's own address, on an
internal network only the chat and the proxy share. The proxy passes only the paths the editor needs and
answers 404 to the server's other pages.

```sh
cd ~/cerea/kit
./configure --office-editor bundled
./configure --check
docker compose pull          # about 4.2 GB, the first time
docker compose up -d
```

`./configure --office-editor bundled`:

- adds the `euro-office` profile to `COMPOSE_PROFILES`;
- creates the shared secret `CHAT_EURO_OFFICE_JWT_SECRET` in `.env` (mode 600), once; it is kept on a re-run
  and never printed;
- writes `CHAT_EURO_OFFICE_URL` (`<your origin>/office`), `CHAT_EURO_OFFICE_INTERNAL_URL`
  (`http://euro-office`) and `CHAT_EURO_OFFICE_CALLBACK_URL` (`http://chat:3000/chat`).

Interactively, `./configure` asks "Office editor" with the choices off, bundled and existing.
`./configure --office-editor off` removes the profile and all four settings.

The first start takes a minute or two; `docker compose ps` says `healthy` when ready. Give the host at
least 2 CPUs and 4 GB of free memory. The limits are `EURO_OFFICE_MEM_LIMIT` (3 GB) and `EURO_OFFICE_CPUS`
(2).

**Upgrading the server:** set `EURO_OFFICE_IMAGE` in `.env` to another tag of
`ghcr.io/euro-office/documentserver` after reading its release notes, then `docker compose pull &&
docker compose up -d`. Files live in Cerea: losing the server's volumes only loses an editing session that was
still open.

**Hardening.** The server has no internet access and no published port. It can reach the chat and everything
the proxy serves, and nothing else. It has memory, CPU and process limits and no privilege escalation. It
cannot run read-only or as non-root, so the network is the boundary. It may call private addresses
(`ALLOW_PRIVATE_IP_ADDRESS`) to reach the chat.

The server signs download addresses of its cached files with a built-in default key that the kit does not
change. Treat a document key like a secret.

## Pointing Cerea at your own Euro-Office

You need the server's **address as users' browsers reach it** and its **JWT secret**.

**Trust it like Cerea itself:** its editor script runs inside Cerea's page (see [Security](#security-in-short)).

```sh
export EO_SECRET='the-server-jwt-secret-at-least-32-characters'
./configure --office-editor existing \
  --office-editor-url https://office.example.org \
  --office-editor-secret-env EO_SECRET
./configure --check && docker compose up -d
```

Or set the four variables in `.env` by hand:

| Variable                        | Meaning                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `CHAT_EURO_OFFICE_URL`          | Where users' browsers reach the server: `https://office.example.org`, or with a path: `https://host/office`. Empty = off. |
| `CHAT_EURO_OFFICE_JWT_SECRET`   | The server's JWT secret, at least 32 characters, the same on both sides. Environment only.                                |
| `CHAT_EURO_OFFICE_INTERNAL_URL` | Where Cerea itself calls the server (its `/command` and the saved files), when that is not the URL above.                 |
| `CHAT_EURO_OFFICE_CALLBACK_URL` | Where the server calls Cerea, with `/chat`: `http://chat:3000/chat`. Default: your origin plus `/chat`.                   |

Cerea checks them when it starts and says exactly which one is wrong in its log (`docker compose logs chat |
grep euro-office`) and on the admin Services page ("Office editor"). A setting that cannot work keeps the editor
off; it never stops Cerea starting. `./configure --check` reports the same.

**What the Euro-Office side must allow**

1. **The secret.** JWT on, for requests in both directions (the defaults of a Euro-Office container:
   `JWT_ENABLED=true`, `JWT_SECRET=<the secret>`, the `Authorization` header). Cerea signs the editor
   configuration and every call it makes to the server; the server signs the file requests and the save reports
   it sends to Cerea. Both are refused without a valid signature.
2. **Cerea's addresses, reachable from the server.** The server calls two of Cerea's routes:
   `GET <callback>/euro-office/file/<token>` (to fetch the file) and `POST <callback>/euro-office/callback/<token>`
   (to report a save). They must be reachable from the server's network: set `CHAT_EURO_OFFICE_CALLBACK_URL` to
   the address the server uses (`http://chat:3000/chat` on the compose network; a public `https://cerea.example.org/chat`
   works too). If that address is private (an RFC 1918 or compose address), the server must be allowed to call
   private addresses: `ALLOW_PRIVATE_IP_ADDRESS=true` on a Euro-Office container. Nothing else needs to be open
   to Cerea from outside.
3. **The server's addresses, reachable from Cerea.** Cerea calls `<internal URL>/command` (to ask an open
   editor to save before the assistant reads) and downloads the saved file from the address the server gives it.
   That address must be on the server you configured: Cerea refuses to fetch a saved file from any other host.
   When the server sits behind a proxy under a path, its `X-Forwarded-Host` must carry that path (below) so the
   address it hands out is one Cerea and the browser can both follow.
4. **Cerea's origin allowed.** The editor runs in a frame inside Cerea's page, and the page loads the editor
   script from the server. If the server is on another host than Cerea, it must allow Cerea's origin to frame
   it (Euro-Office 9.3.8 sends no frame restriction by default; a proxy or a security policy you add may) and to call
   it from the page. Serving it on the
   same address under a path, as the kit does, avoids both.
5. **https.** When Cerea is served over https, the server must be too: browsers block an http editor in an
   https page. Cerea refuses that configuration and says so.
6. **Behind a proxy under a path** (for example `https://cerea.example.org/office`): the proxy strips the path
   and sets `X-Forwarded-Host: <host:port>/office` and `X-Forwarded-Proto: https`; WebSocket upgrades and long
   requests must pass. The kit's Caddy route (`caddy/Caddyfile`, `/office`) is a working example.

**Firewall notes.** The browser needs the server's public address; the server needs Cerea's callback address;
Cerea needs the server's internal address. Nothing else. The server never needs the internet.

**Check that it works.**

1. `./configure --check` shows no editor error, and the admin **Services** page shows "Office editor:
   connected, version 9.x.y".
2. Open a Word file from one of your own chats. It opens in the editor within a few seconds.
3. Type a sentence and close the pane: the file card lists a new version.
4. Reopen it, type something without closing, and ask the assistant to "read the file and quote the last
   sentence". It quotes it, and its answer says you edited the file.

## When it does not work

| What you see                                                              | Cause                                                                                                                            | Fix                                                                                                                  |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Files open as previews; the log says "Office editor stays off: ..."       | A setting is missing or wrong (the line names it)                                                                                | Fix `.env` (or run `./configure --office-editor ...`), `docker compose up -d`.                                       |
| Files open as previews; Services shows "set up, but not answering"        | The server is down, still starting (about 3 minutes), or Cerea cannot reach its internal address                                 | `docker compose ps`, `docker compose logs euro-office`; check `CHAT_EURO_OFFICE_INTERNAL_URL`.                       |
| The pane stays on a spinner, then shows the preview                       | The editor script did not load in the browser: wrong public URL, http editor in an https page, or a proxy not passing the path   | Open `<URL>/web-apps/apps/api/documents/api.js` in the browser. Check the URL and the proxy headers.                 |
| The editor opens but says it cannot download the document                 | The server cannot reach Cerea's `/euro-office/file/` address, or it refuses a private address                                    | Check `CHAT_EURO_OFFICE_CALLBACK_URL` from inside the server's network; `ALLOW_PRIVATE_IP_ADDRESS=true`.             |
| The editor shows an error about the security token or "-8"                | The two secrets differ, or JWT is off on one side                                                                                | Use the same secret on both sides; keep JWT on.                                                                      |
| The editor works but no version appears after editing                     | The server cannot call Cerea's `/euro-office/callback/` address, or the saved file's address is not under `CHAT_EURO_OFFICE_URL` | Log lines `euro_office_callback_url_refused` or `euro_office_callback_failed`; check the proxy's `X-Forwarded-Host`. |
| Pages of the editor load from the wrong address (404s under `/web-apps/`) | The proxy under a path does not set `X-Forwarded-Host` with the path                                                             | Set it to `<host>/<path>`, strip the path.                                                                           |
| "The assistant could not read my last changes"                            | The editor did not answer the save request within 10 seconds                                                                     | Check the server's load and `docker compose logs euro-office`; the assistant reads the last saved version meanwhile. |
| A save is refused in the log: `euro_office_save_refused`                  | The server returned something that is not a valid Word, Excel or PowerPoint file of the kind opened                              | Check the server's version and logs; the server keeps its own copy and retries.                                      |

The log never contains the signed links or the secret: a request is logged by its route.

## Security in short

!!! warning "The server's code runs in Cerea's page"

    The editor script is loaded from the server and runs with Cerea's own access: whoever controls or changes
    that server can read your users' chats and act as them. Connect only a server you operate, or trust as
    much as Cerea itself, over https, and keep it patched.

- Every call between Cerea and the server is signed with the shared secret; unsigned requests are refused.
- File links Cerea gives the server cover one file version and last 15 minutes (the save-report link: 24
  hours).
- Cerea fetches a saved file only from the configured server, without following redirects, and stores it only
  if it is a valid Office file of the kind opened.
- No cookies travel, and the routes the server calls are rate limited.
- With the secret, a server can read the file versions Cerea gave it a link for and write new versions of
  them. It cannot read other chats or make Cerea fetch other hosts. Treat the secret like a password, and give
  each Cerea its own.
- The routes the server calls accept only its own request tokens: the editor configuration a browser holds is
  refused there.
- A save report seen on the network could be replayed for about five minutes; it makes no second version.
