# Setting up the Office editor

Cerea can open Word, Excel and PowerPoint files in a [Euro-Office](https://github.com/Euro-Office) Document
Server, in the side pane, instead of previewing them (what users get:
[Office editor](office-editor.md)). It talks to the server directly, with a URL and a shared secret: no
Nextcloud or other file host in between. Any Euro-Office or ONLYOFFICE-compatible server works.

Euro-Office is AGPL-3.0 software. Cerea never bundles or modifies it: it is its own service from its own image
(or yours), and Cerea's page loads the editor script from that server when a file is opened.

You have two ways. Nothing configured: nothing changes, files keep their previews.

|                  | The kit runs it (reference set-up)          | Your own server                            |
| ---------------- | ------------------------------------------- | ------------------------------------------ |
| You run          | `./configure --office-editor bundled`       | `./configure --office-editor existing ...` |
| The server is    | a container next to Cerea, behind its proxy | one you already have                       |
| Resources        | image 4.2 GB, about 1.3 GB RAM, 2 CPUs      | yours                                      |
| Settings written | all four, and a secret                      | the ones you give                          |

## The reference set-up: the kit runs it

The kit has a `euro-office` profile: the server at a pinned version (`ghcr.io/euro-office/documentserver:v9.3.8`),
served by the kit's own proxy under `/office` on the same address as Cerea, on an internal network that only the
chat and the proxy share. The proxy passes only the paths the editor needs (its pages, scripts, fonts, the
document files and the live-editing connection) and answers 404 to the server's other pages, so its start page and
version are not public.

```sh
cd ~/cerea/kit
./configure --office-editor bundled
./configure --check
docker compose pull          # about 4.2 GB, the first time
docker compose up -d
```

`./configure --office-editor bundled`:

- adds the `euro-office` profile to `COMPOSE_PROFILES`;
- mints the shared secret (`CHAT_EURO_OFFICE_JWT_SECRET`, 64 characters) into `.env`, which is mode 600, once: a
  second run keeps it, and the secret is never printed;
- writes the three addresses: `CHAT_EURO_OFFICE_URL` (`<your origin>/office`), `CHAT_EURO_OFFICE_INTERNAL_URL`
  (`http://euro-office`, where the chat calls the server) and `CHAT_EURO_OFFICE_CALLBACK_URL`
  (`http://chat:3000/chat`, where the server calls the chat).

Interactively, `./configure` asks "Office editor" with the same three choices (off, bundled, existing).
`./configure --office-editor off` removes the profile and all four settings.

The first start takes a minute or two (its health check allows up to 180 s). `docker compose ps` says
`healthy` when it is ready. Then open a Word file from a chat of your own: the editor opens in the pane.

**Resources.** Measured on the reference box with the pinned version (`v9.3.8`): the image is 4.2 GB on disk
(4,207,334,113 bytes), memory is about 0.65 GiB right after it starts and has reached 1.3 GiB with three documents
open, CPU is idle most of the time with short peaks while a document loads, and clicking a file to the editor
being ready takes 0.9 to 2.0 s (1.6 s the first time after a restart). The profile limits it to 3 GB and 2 CPUs
(`EURO_OFFICE_MEM_LIMIT`, `EURO_OFFICE_CPUS`). Give the host at least 2 CPUs and 4 GB of free memory for it. It is
healthy about a minute after it starts on this box (the health check waits up to 180 s before it can fail).

**Upgrading the server.** Change `EURO_OFFICE_IMAGE` in `.env` to another `vX.Y.Z` tag of
`ghcr.io/euro-office/documentserver`, after reading its release notes, then `docker compose pull && docker compose up -d`.
Files are Cerea's: the server's volumes (`euro-office-data`, `-logs`, `-lib`, `-db`) are working space, and
losing them only loses an editing session that was still open.

**Hardening in the profile.** On its own internal network (no internet, no published port); only the chat and
the proxy share it, so it can reach the chat and everything the proxy serves, and nothing else. Its own volumes; no capability beyond what its start-up needs, no privilege escalation, a
process cap, memory and CPU limits. It can run neither with a read-only filesystem nor as a non-root user, which
is why the network is the boundary. It is allowed private addresses (`ALLOW_PRIVATE_IP_ADDRESS`) because it
calls the chat by its compose name (`ALLOW_META_IP_ADDRESS` is not needed and is not set).

The server signs the download addresses of its own cached files with a built-in default key that the kit does not
change, so treat a document key like a secret: only your users' browsers and the server see it, and
a download address is useful only for the last saved copy of that one document.

## Pointing Cerea at your own Euro-Office

You need the server's **address as users' browsers reach it** and its **JWT secret**.

**Trust.** Cerea's page loads the editor script (`api.js`) from this server and runs it inside Cerea's own page,
with the same access as Cerea's code: whoever controls the server, or can change what it sends, can read your
users' chats and act as them. Connecting an existing server therefore means trusting it like Cerea itself. Connect
only a server your organisation runs, over https, and keep it patched.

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

- Every call between Cerea and the server is signed with the shared secret and checked on arrival; a request
  without a valid signature is refused. The file links Cerea gives the server are scoped to one file version, last
  15 minutes (the save report link: 24 hours), and are signed with a key only Cerea holds.
- Cerea fetches a saved file only from the server it is configured for, without following redirects, up to the
  deliverable size limit, and stores it only if it is a well-formed Office file of the kind opened.
- No cookie travels in either direction, and the routes the server calls have rate limits.
- With the secret, a server can read the file versions Cerea gave it a link for and write new versions of those
  files; through Cerea's own routes it cannot read other chats or make Cerea fetch other hosts. Treat the secret
  like a password, and give each Cerea its own.
- **The server's code runs in Cerea's page.** The editor script is loaded from the server and runs with Cerea's
  own access, so a server that is controlled by someone else, or changed by them, can act as any user who opens
  an Office file. The kit's own container is part of your installation; a server you connect with
  `--office-editor existing` must be one you operate or trust as much as Cerea itself, over https.
- The two routes the server calls accept only its own request tokens: the editor configuration a browser holds
  is signed with the same secret and is refused there. A link alone, or a link with a browser's configuration,
  opens nothing.
- The server's save reports are signed and short-lived (about five minutes). A report seen on the network could
  be sent again within that time; it makes no second version, because a save with the same content is dropped.
