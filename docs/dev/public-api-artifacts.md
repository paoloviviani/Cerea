# Artifacts and MCP apps in the public API

Entries: `src/lib/api/v3/artifacts.ts`.

## Artifacts

- `GET /artifacts` names a produced file by the `fileId` and `versionId` of
  [the files endpoints](conversation-files.md), so its bytes are read there.
- An `artifact` item (a document inside the messages) has no file: its versions are the artifact
  parts of the chat's messages, and `/conversations/{id}/artifacts/content` gives the latest one as a
  download.
- `web.pruned` after deleting older versions is for the web interface alone. An app reads the
  chat's messages and files again.
- An agent's copy is made by `POST /agents/artifacts` when the user first opens the shown file,
  never when the agent shows it. A `not_found` there is final; `copied: false` with `unavailable`
  may pass.
- A version of a copy has its own id: it is not the digest of its file.

## MCP apps

A tool's result that has a page carries `app` (`Update.tool.result.app`). The page and everything
it sends are untrusted: it comes from the connector, not from Cerea.

What the page is given:

- tool input: `app.input`, the call's arguments as sent. Without it, the call's `parameters`, where
  a value that is a string holding a JSON object or array stands for that value;
- tool result, from `outputs[0]`: `content` if it is a list with entries, else one text block of
  `text`; `structuredContent` from `structured`. Where the update says `truncated`, read the whole
  from `tool-updates`.

### What the client must enforce

The operations' descriptions in the contract state the same rules.

1. Show the page in a web view of its own with an opaque origin: no cookies or storage of the
   app's, no way to the app's token or to Cerea's origin, no native bridge but the MCP Apps one, and
   no referrer on what it loads.
2. Scripts only: no same origin, popups, downloads, modals, forms or top navigation.
3. Put `app.contentSecurityPolicy` in a `meta` tag before any of the page's markup (or send it as
   the policy of whatever serves the page to the web view).
4. Allow no network beyond `app.network`, and never Cerea's own origin, whatever is listed there.
   Show the user the origins the page may reach (`connect`, `resources`, `frames`).
5. Grant no device permission (camera, microphone, location, clipboard) that `app.permissions`
   does not list.
6. Cancel every navigation of the view before it loads, after the page's own document. A second
   document loaded in the view, or a second `ui/initialize`, closes the bridge and the view. (The
   web interface cannot cancel a navigation: it closes the view when the second document loads.)
7. Draw at most 2 MiB of HTML.
8. Answer only `ui/initialize`, `ping`, `tools/call`, `ui/message`, `ui/open-link`,
   `ui/request-display-mode` and the size and log notifications. Refuse every other request.
9. Calls: send `tools/call` only to `…/mcp-apps/calls`, with `app.connector`. On
   `approval_required`, ask in the app's own interface, which the page can neither draw over nor
   press; show the tool and the arguments; arm its buttons only after a short delay. Send `approval`
   only with what the user chose, with exactly the same `tool` and `arguments`. Send `deny` also
   when the user closes the view with the question open: the chat's one waiting place is otherwise
   held for 2 minutes. `limit_reached`: another question is open in this chat, so try again after it
   is answered. `rate_limited`: wait as long as `Retry-After` says. The web interface also holds a
   page to 20 calls in 10 seconds and 3 questions at once.
10. Links (`ui/open-link`): show the address and ask first, `http` and `https` only, without a user
    name or password, and open it in the system browser.
11. Messages (`ui/message`): role `user` with text blocks only, at most 4,000 characters kept,
    offered to the user as a suggestion, never sent or typed by itself, at most one in 10 seconds.
12. Full screen only just after the user acted on the view (the web interface: within 3 seconds),
    refused to the page for 10 seconds after the user left it, and the user can always leave it.

`POST …/mcp-apps/reports` is optional, once per view, with where a failure came from and no text.

## Experiment dashboards

A dashboard's address is in the output of the tool that printed it. `GET /trackio?space=` says
whether a Space named before its run is up. Stop asking at `live` or `failed`; `missing` and
`building` can last hours.
