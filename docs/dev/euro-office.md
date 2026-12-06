# Euro-Office as the Office editor (spike, draft)

Cerea can connect directly to any Euro-Office (ONLYOFFICE-compatible) Document Server with a URL
and a JWT secret, no Nextcloud in between. Word, Excel and PowerPoint files of the owner's own chat
then open in that server's editor inside the side pane.

## Settings (environment, `kit/compose.yaml` passes them through)

| Variable                        | Meaning                                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `CHAT_EURO_OFFICE_URL`          | Where browsers reach the server (they load `<url>/web-apps/apps/api/documents/api.js`). Empty = off. |
| `CHAT_EURO_OFFICE_JWT_SECRET`   | The server's `JWT_SECRET`, at least 32 characters. Read from the process environment only.           |
| `CHAT_EURO_OFFICE_INTERNAL_URL` | Where Cerea itself calls the server (Command Service, result download), when not the public URL.     |
| `CHAT_EURO_OFFICE_CALLBACK_URL` | Where the server calls Cerea, `/chat` included; the public origin plus `/chat` when empty.           |

Not configured: nothing changes (`officeViewer.ts` falls back to the in-page Word editor on this
branch, else the preview).

## Pieces

- `utils/officeViewer.ts`: the one place that decides which viewer a file gets.
- `EuroOfficeIsland.svelte`: asks `POST /conversation/<id>/euro-office` for a signed `DocEditor`
  config, loads `api.js`, mounts the editor, watches `GET .../euro-office/status`.
- `server/euroOffice/`: `config` (settings, `toServerUrl` allow-list), `jwt` (HS256), `tokens`
  (file and callback links, document key), `session` (editor config), `store` (read a version,
  save a version), `commandService` (forcesave).
- `GET /euro-office/file/<token>`: the exact stored version, for the server only. No cookie.
  The URL carries a 15-minute link scoped to one file version and the server's JWT must be in
  `Authorization`.
- `POST /euro-office/callback/<token>`: the server's save reports. JWT checked, the document key
  must match the link's version, status 2 and 6 store a new version (tool `euro_office`,
  derived from the opened version), the result URL must point at the configured server.
- `doc_outline`, `doc_read` and `doc_edit` (`loadDocument`) call `syncOpenEditor` first: a
  Command Service `forcesave` on the open session's key, then wait (10 s) for the version.

Both `/euro-office/...` routes are in the login wall's public list: the server has no session.
