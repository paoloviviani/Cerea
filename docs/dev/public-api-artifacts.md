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

## MCP apps

A tool's result that has a page carries `app` (`Update.tool.result.app`). The page and everything
it sends are untrusted: it comes from the connector, not from Cerea.

What the page is given:

- tool input: the call's `parameters`. A value that is a string holding a JSON object or array
  stands for that value;
- tool result, from `outputs[0]`: `content` if it is a list with entries, else one text block of
  `text`; `structuredContent` from `structured`. Where the update says `truncated`, read the whole
  from `tool-updates`.

### What the client must enforce

1. Show the page in a web view of its own with an opaque origin: no cookies or storage of the
   app's, no way to the app's token or to Cerea's origin, no native bridge but the MCP Apps one.
2. Scripts only: no same origin, popups, downloads, modals, forms or top navigation.
3. Put `app.contentSecurityPolicy` in a `meta` tag before any of the page's markup (or send it as
   the policy of whatever serves the page to the web view).
4. Allow no network beyond `app.network`, and never Cerea's own origin, whatever is listed there.
5. Grant no device permission (camera, microphone, location, clipboard) that `app.permissions`
   does not list.
6. A second document loaded in the view (the page navigating itself) closes the bridge and the view.
7. Draw at most 2 MiB of HTML.
8. Calls: send `tools/call` only to `…/mcp-apps/calls`, with `app.connector`. On
   `approval_required`, ask in the app's own interface, which the page can neither draw over nor
   press; arm its buttons only after a short delay. Send `approval` only with what the user chose.
   `limit_reached`: another question is open in this chat, so try again after it is answered.
9. Links (`ui/open-link`): show the address and ask first, `http` and `https` only, and open it in
   the system browser.
10. Messages (`ui/message`): text only, offered to the user as a suggestion, never sent or typed by
    itself.
11. Full screen only just after the user acted on the view.

`POST …/mcp-apps/reports` is optional, once per view, with where a failure came from and no text.

## Experiment dashboards

A dashboard's address is in the output of the tool that printed it. `GET /trackio?space=` says
whether a Space named before its run is up. Stop asking at `live` or `failed`; `missing` and
`building` can last hours.
