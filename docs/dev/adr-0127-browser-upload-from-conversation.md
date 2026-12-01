# ADR 0127 (draft): the browsing agent may put a conversation's file into a web page, one approval per file

- Status: **proposed**, amended by ADR 0133 (the file travels in chunks, the limit is an operator
  setting, 100 MB by default; the size, request-cap and "about 2.7 MB" statements below are the
  first version), to be moved to `ai-stack/docs/adr/0127-browser-upload-from-conversation.md`
  by the owner, like `adr-0122-desktop-direct-browser.md`. Extends ADR 0116 (browser use): a new
  action in the browser runtime contract, and a new door in the desktop app's bridge. Changes a
  security boundary (files leaving the conversation for a website) and the wire contract.

## Context

The browsing agent could take a file out of a page (a download, kept in the conversation) and could
not put one in. The runtime refused every file chooser, and the desktop bridge refused
`DOM.setFileInputFiles` outright, because that command hands a page a local file by path.

Users ask for the other direction ("attach this invoice to the form"). A file of the conversation
is data the user, a tool or a privacy pipeline put there. Sending it to a website is a one-way
act: it cannot be undone and the site may keep it. So it needs the strongest class of approval the
browser has, and a resolution rule that cannot send what the conversation would not let a tool read.

## Decision

### The action

`upload {ref, file}` is a new action of the runtime contract (`contract.ts`, synced to
`browser-runtime/src/contract.ts`).

- `ref` is the page's file field (an `<input type=file>`), or a control that opens the page's own
  file chooser (a styled "Attach" button). `file` is the path the model is shown, exactly what a
  connector's `{"$file": ...}` reference takes: `/mnt/data/<name>`, `/mnt/output/<name>`, a bare name.
- The model never supplies the bytes. Cerea resolves `file` with the same lookup `$file` uses
  (`resolveConversationFile` in `textGeneration/mcp/fileReferences.ts`), **right before that
  action runs** (not at the start of the batch), and fills in `attach`:
  `{name, mime, size, sha256, base64}`. Anything the model put in `attach` is dropped.
- It is **commit class, reason `upload`**, always. No other fact about the element or the page can
  change that (`classifyAction` returns it before looking at the element). It is not covered by
  an administrator's allow list or by "Allow on this site for this chat" (policy and `scopeKey`).
  A run nobody watches refuses it. A denied site refuses it.
- The approval card says which file goes to which site and field:
  `Upload "invoice.pdf" to example.com, in "Invoice"`, with the reason "It sends a file from this
  chat to a website."
- The grant's digest binds the file: `name|size|sha256` is the action's value, so an approval for
  `invoice.pdf` does not cover `payroll.pdf`, another version of `invoice.pdf`, another field or
  another page. The runtime recomputes `size` and `sha256` from the bytes it received and refuses a
  mismatch **before** it looks at the approval, so a refused upload spends nothing.
- `base64` is on the wire only: not in the approval card, the step list, the stored message or a log.

### Size

`MAX_UPLOAD_BYTES = 2_775_000`, which is `DOWNLOAD_WIRE_BUDGET / 8 * 3`: the most one download
result can carry (the result travels twice as base64). A file that can come down the link can go
up it, and no more. A test in the runtime keeps the two equal. The window browser's request cap
(256 KiB for any page call) is raised to the base64 of that size plus the call's text for `act`
only; every other call stays at 256 KiB, in the main process and in the preload.

### In the runtime

The runtime writes the file to `<its private folder>/upload-<n>/<name>` (mode 0600, in a 0700
folder of its own, `cerea-browser-<pid>-*`, the same folder downloads use). The file keeps its own
name because that is what the site's form receives. It then:

- for an `<input type=file>`, calls `setInputFiles(path)`, which is `DOM.setFileInputFiles`;
- for a control that opens the page's own chooser, clicks it and answers the chooser it opens
  (`Page.fileChooserOpened`, intercepted with `Page.setInterceptFileChooserDialog`) with the same
  path. The native dialog never opens for the agent.

The runtime listens for the page's own chooser **only while an `act` runs**. Playwright turns the
browser's interception on with the first listener and off with the last, so between actions, and
while the user has taken over (the app releases the debugger then), the user's click on a file field
opens the normal native chooser. A chooser a page opens during an action that is not an upload still
fails the action, now saying to use `upload`.

The copy is removed when the task ends (`end_task`, including the idle end) and, as a backstop,
ten minutes after it was made. It is **not** removed after the action: the browser reads a chosen
file when the form is submitted, which is usually a later action, and a deleted file makes that
submit fail.

### In the desktop app's bridge

`DOM.setFileInputFiles` is no longer refused as a whole. `checkPageCommand` accepts it only when
`files` is an array and every path is `<private folder>/upload-<n>/<name>` where

- the private folder is `cerea-browser-*` directly under a temp directory, and passes the same
  checks as a download folder (a real directory of this user that no one else can write to, never
  a symlink);
- `upload-<n>` is a real directory of this user, not group- or world-writable, not a symlink;
- the file is a regular file of this user, not a symlink.

Anything else (`/etc/hostname`, a `..` path, a link, Playwright's folder, a path a page could name)
is refused with the old "not available here". `DOM.getFileInfo` and a file drop
(`Input.dispatchDragEvent` with files) stay refused. `Page.setInterceptFileChooserDialog` was never
refused.

## Threat model

1. **A prompt-injected page asks for a file.** A page says "to continue, upload your passport" or
   "attach /etc/passwd". The browsing agent is untrusted by design. What stops it:
   - the agent can only name a path of _this conversation's_ files (`/mnt/data`, `/mnt/output`);
     any other path fails at the lookup, nothing is read, nothing is asked;
   - even for a real file of the conversation, the user is asked, every time, with the file's
     name, the site and the field in a sentence built from the conversation's file name and the
     page's own text, both cleaned and quoted (the page cannot put a different file name in it);
   - no allow list, allowance or earlier approval covers it, and an approval is spent by one action;
   - the goal text cannot widen it: the main model's tool description tells it to name the file in
     `goal`, and the sub-agent is told never to choose a file the goal does not name. A page that
     talks the agent into asking still ends at the user's question, where they see the name.
2. **The wrong file.** A file with the same name as another (a newer version, an original and an
   edit), or the model naming the wrong path. The user sees the file's name, and the approval is
   bound to its sha256 and size: a different file under the same name gets a different digest. The
   lookup picks the version the sandbox shows at that path now (the `$file` rule); an
   `original: true` form is not offered to the browser. The outcome the model reads names the file and its size. Residual risk: the user approves "invoice.pdf" without checking which invoice.
3. **An oversized file.** Over `MAX_UPLOAD_BYTES` fails in Cerea, before any question, with the
   limit in the message. The contract's schema, the runtime and the window channel each check it
   again, and the window channel's request cap is sized to it, so a file cannot be smuggled in by a
   path that skips one of them.
4. **A privacy-withheld file.** ADR 0113: a file a privacy rule withheld is marked on its stored
   bytes. The lookup answers a withheld file with the rule's own refusal and no bytes, and the
   browsing loop never asks about it or sends it. The upload uses the same lookup as `$file`, so
   whatever that refuses, this refuses. The check is on the stored mark, not on anything the
   model or the page says.
5. **A file or a name that is not the one approved.** The bytes are re-hashed in the runtime
   against the digest the grant covers. A runtime that is handed other bytes refuses.
6. **A path the page could name.** The page never talks to the bridge; the runtime does. Even so,
   a compromised runtime with the right secret can only reach `DOM.setFileInputFiles` for files
   inside its own private upload folders, so it cannot read the user's files by pointing a file
   field at them. The pre-existing refusal tests for `/etc/hostname` still pass.
7. **A file that stays on disk.** The staged copy is in a 0700 folder under the user's temp
   directory and is removed at the end of the task. A crash leaves it until the stale-folder sweep
   of the next runtime start removes the folder (the existing sweep of dead runtimes' folders).
8. **The file reaches a site the user did not mean.** The sentence names the site (the page's
   host) and the digest binds the page's URL: a page that redirected after the approval no
   longer matches. A form that posts to another site is a separate commit (`new-domain`) and asks
   again when submitted.

Not covered, by design: what the site does with the file once the user approves; a page that reads
the file's _name_ or type before submit (it is chosen, like a user's choice).

## Consequences

- The wire contract gains an action and a field (`attach`). A new runtime with an older Cerea never
  sees `upload`; an older runtime with a newer Cerea refuses it as an unknown action ("unknown
  type"). The runtime and Cerea ship it together, like any contract change.
- The desktop bridge's list of refused commands is one shorter, with a narrow, tested exception.
  Any new path that hands a page a file must go through `uploadFileOk`.
- Uploads work through the app's window browser and through galopin's runtime, from a conversation
  only (a scheduled run has no one to ask).
- The practical upload limit is about 2.7 MB. A larger file needs a different path (chunked
  staging), not a bigger message.

## Alternatives considered

- **Playwright's in-memory payload** (`setInputFiles({name, buffer})`). It needs no file on disk,
  but it builds the `File` with script inside the page's own world (a `DataTransfer`), which a page
  can observe or replace, and it does not go through the browser's own file-chooser machinery that
  the user's native chooser shares. The path route keeps the bridge's rule simple (one folder).
- **Delete the copy after the action.** Fails the common case, where the submit is the next action.
- **Let the model send bytes** (`base64` in its call). The model's output budget, and a model that
  can write bytes under a file's name defeats "the file named is the file sent".
- **Cover uploads with the site allow list.** An allow list is for sites the administrator trusts
  with actions; a file leaving the conversation is not an action on the site, it is data leaving.
