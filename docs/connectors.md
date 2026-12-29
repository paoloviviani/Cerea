# Connectors

!!! info "For users; the last sections are for administrators"

    Adding services the assistant can use, signing in, and what asks your approval. Servers on your
    own computer: see [Local connectors](local-connectors.md).

A **connector** gives the assistant the tools of a service: your notes, a tracker, mail, a search
service. It is a remote [MCP](https://modelcontextprotocol.io) server, added under **Resources**,
**Connectors**. Cerea does not run these servers itself. One that runs on your computer is a
[local connector](local-connectors.md), listed there under **On your computers**.

Step-by-step pages: [Google Workspace](connectors-google-workspace.md) and
[Microsoft 365 and Outlook](connectors-microsoft.md). To let the assistant use a browser, see
[browser use](browser-use.md) or the [browser extension](browser-extension.md).

## Adding one

Click **Add connector** and enter the server's address. Cerea asks the server how it signs you in:

- **Sign in.** A consent page on the provider's site, which returns you to the chat. If the service
  does not let apps register themselves, choose **Sign in with my own app details (advanced)** and
  enter the client ID and secret from that service, or ask whoever runs it for them.
- **A static token.** Paste an access key and, if the server expects a particular header, its name (for
  `Authorization` the value is sent as a bearer token).
- **None**, for an open or private-network server.

The optional **Scopes** field (space or one per line) narrows what Cerea asks for at sign-in. Left
empty, it asks for everything the server offers, which can be far more than you need. Changing a
connector's scopes signs everybody out of it.

Your sign-in and keys are kept on the server, encrypted, and never sent back to your browser. An OAuth
sign-in is yours alone, even on a connector an administrator provides. **Only connect to servers you
trust.**

### Names are unique

Each connector you can see has its own name (capitals and extra spaces are ignored). A name already
taken is refused: "A connector named "X" already exists. Choose another name." If two clash anyway,
one is left out and marked **Same name as another connector: rename it**: a deployment's connector
wins over yours, yours over one on your computer, and of two of a kind the older one stays.

## Using them

Each connector is a row in **Resources → Connectors**, with a switch that turns it on or off in your
chats. Open the row for its address, its tools, **Check** and the sign-in. A connector that is on is
available in every chat; there is nothing to choose per chat. A connector that needs a sign-in is not
offered until you have signed in.

You do not need to name one. The assistant sees the connectors that are on and loads a connector's
tools when a request needs them ("Loaded Maps"). Once loaded, it stays loaded for that chat.

**Actions that may change something ask first.** A tool the connector marks read-only runs without a
card. Otherwise the card shows the tool and its arguments, with **Deny**, **Allow for this chat** and
**Allow once**. The **shield** in the composer changes that for the current chat, and
**Asking before acting** in your settings changes the default. See [the chat page](chat.md) for what
each choice does. The read-only mark is the connector's own word, so add connectors you trust. A server
may also ask you something mid-reply, as a form in the chat.

## Coding agents

A coding agent on one of your computers can use your connectors too, **none by default**: switch them
on for a session, or as a project default. Cerea runs each call with your own sign-in or key, and the
credential never reaches the computer. A connector your administrator set to off, one you switched off,
or one needing a sign-in is not offered to the agent. Each call is recorded (connector, tool, outcome,
never the arguments) and follows the session's permission level. See [the Agents panel
guide](code-panel.md).

## Files a connector returns

A file a tool returns becomes a file of the chat: it appears in **In this chat** with a download card,
code can read it at `/mnt/data/<name>`, and the assistant opens it with the document tools when the
task needs it. It is recognised when the connector returns a file resource, an image or audio, or
base64 text of at least 1 KB that decodes to a known type (PDF, image, Office file). A file over 50 MB
is not kept, and the result says so.

A model that sees images looks at a returned picture, for example one from a folder you share, when
your question needs it. A model that does not see images can only use the picture in code or in a
document. When two different pictures have the same name, as in two shared folders, both are kept
(`photo.jpg`, `photo-2.jpg`). Other files with the same name and different content become a new version.

## Sending a file to a connector

To send a file (a GitHub commit, an upload) the assistant passes a file reference instead of pasting
the content, so large and binary files work. Ask for it plainly: "Commit the report I attached". You
see the reference on the approval card and in the chat, never the content.

- It can send your upload as it was, the latest version of a chat file, or a file a code run or tool
  produced. It cannot reach other chats' files.
- A file a privacy rule withheld is never sent.
- **The file is not redacted.** Its raw content goes to the connector you chose.
- 8 MB a file, 16 MB a call. Over that, nothing is sent.

## Folders you share from the desktop app

The [desktop app](agent-machines.md) offers a connector of its own, **cerea-files** ("Folders you share
from this computer"). It is **on by default**; you can switch it off. Until you share a folder, it
offers nothing.

- You choose the folders, each with **Allow changes** (off by default). The assistant reads all of
  them, and creates, edits and moves files only where changes are allowed. It cannot delete, and a move
  never replaces an existing file.
- The assistant can save any file of the chat there, up to 30 MB, not only text: for example a Word
  document it read from the folder and changed, a new spreadsheet or a picture.
- A file changed on the computer since the chat last read or saved it is not replaced: the
  assistant has to read it again. A file the chat never read can be replaced when the assistant
  asks to.
- **Undo.** When the assistant replaces a file, the chat shows **Undo** under that change. The
  computer keeps the replaced file for 30 days in galopin's own folder, never in yours, up to 1 GB
  in all (the oldest copies go first). A file over 50 MB has no copy and cannot be brought back, and
  neither a new file nor a move or a rename has an Undo. It needs the computer on, a folder that
  is there and still allows changes, and a file that has not changed again since: otherwise nothing
  is written. If you stop sharing a folder, the copies of its files stay in galopin's folder until they expire.
- A computer with an older version of galopin or the desktop app saves only text files of up to
  1 MB, and offers no Undo. Update it to save other files.
- Files whose names start with a dot are not listed, searched or read.
- galopin's own folder is never part of a shared folder: the assistant does not see it, also when you
  share a folder that holds it.
- The Library folder (macOS) or AppData (Windows) is left out of a shared home folder; to use
  something in it, such as iCloud Drive, share that folder itself.
- Office and PDF files arrive as files of the chat. To keep one in a knowledge base, ask the assistant
  to [add it](knowledge.md).
- Nothing here asks beyond your **Asking before acting** setting.

It works while the app (or `galopin run`) is running with that profile. More:
[Local connectors](local-connectors.md#files-on-your-computer).

## Apps from a connector

Some connectors come with an interactive page (a map, a diagram editor, a PDF viewer), shown inside the
tool's result in the chat.

- The page runs in a locked box: it cannot see your session or other chats, and loads only from the
  addresses the connector declared (listed on the card).
- Its own page-only tools run without asking. A call to a tool the assistant also uses asks you first:
  **Deny**, **Allow this tool for the rest of the conversation** or **Allow once**.
- A message the page proposes lands in your message box for you to send. Links ask first. You can open
  the page full screen.
- If it does not show properly, **Show details** lists why (copy it for your administrator), and
  **Reload view** starts it again.
- The page is kept with the chat, so it shows again after a reload.

Not supported: writing into the assistant's context, downloads, picture-in-picture, camera, microphone,
location, pages needing browser storage, and pages in shared links (they show text).

Turn apps off for a connector you added with **Allow apps from this connector** in its edit form. A
local connector may always show them.

## Connectors for everybody

Administrators add connectors for all users. They appear under **Built-in connectors**, on from the
start, with a switch, or marked **Always on**. Each user still signs in to a shared OAuth connector
themselves. They are edited in **Administration**, **Connectors**, not in Resources.

| Sign-in mode                         | Who holds the credential                                 |
| ------------------------------------ | -------------------------------------------------------- |
| **Each user signs in** (OAuth)       | Each user, on the server, encrypted                      |
| **Each user provides their own key** | Each user, on the server, encrypted                      |
| **Shared access key**                | The connector: **everyone uses the administrator's key** |

**Each user provides their own key** suits services with personal access tokens, such as GitHub's.
The administrator enters the address, the header that carries the key (default
`Authorization: Bearer`; other names send the raw key) and a help text. Users click **Add your key**;
until then the connector is off for them. A refused key reads **Your key was refused**. Removing the
connector or changing its address deletes every user's key. **Check** accepts an optional test key,
used once and not stored. This mode exists only for connectors added in Administration, not in `MCP_SERVERS`.

The tool list of an OAuth connector comes from the checking administrator's own sign-in. Users who are
not administrators see the address without its query string and no server error text.

**Apps.** **Allow apps from this connector** turns them off per connector. **Apps from connectors** in
Administration, Connectors sets `Off`, `Only connectors provided here` or `All connectors` (the default). `MCP_APPS`
(`off`, `deployment`, `all`) sets the default and a saved choice wins; an unknown value reads as off.

## For operators

- Connectors can also come from the `MCP_SERVERS` variable (see [Configuration](configuration.md)):
  fixed address and headers, no sign-in per user.
- Credentials need `CHAT_SECRET_KEY`. Without it, connectors cannot store one.
- On a kit install, command-line (stdio) MCP servers can run as containers beside the stack as built-in
  connectors; see "Server-side MCP servers" in the kit README. Everyone shares them, so use them only
  for servers without a personal credential.
