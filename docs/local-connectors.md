# Local connectors

!!! info "For users who run MCP servers on their own computer"

    Offering the servers on your laptop or server to your chat, without opening a port to the
    internet. For services on the web, see [Connectors](connectors.md).

A **local connector** is an [MCP](https://modelcontextprotocol.io) server on a computer you control:
a filesystem server over your notes, a database tool, a CRM on `127.0.0.1`. **galopin** connects out
to Cerea and passes the traffic through, so the assistant can use its tools while the server, its
files and its secrets stay where they are. Cerea cannot add a server or start a command: the
computer's own file lists what it offers.

The [desktop app](agent-machines.md) sets this up for you. Without it, follow the steps below.

## Who may use it

With the Pystino gateway, your administrator grants local connectors per group (`local_connectors`, on
by default for new groups, separate from coding agents). Without it, **Resources**, **Connectors**
says "Your administrator has not enabled local connectors for your groups", and the computer is
disconnected until a group grants it. If the section says the gateway is not configured for the chat,
tell your administrator.

## Enroll a connectors-only computer

Such a computer needs no coding agent and no billing group. Sign in to Cerea in your web browser once
first, or `galopin run` is refused. Install galopin as shown under **On your computers**, then:

```sh
galopin enroll --connectors-only --cerea "$CEREA_BASE_URL"
galopin run
```

`enroll` opens your browser to sign in (or prints a link and code for another device) and saves a
refresh credential in `<config-dir>/galopin/credentials.json`. An older galopin may also need
`--issuer` and `--client-id`; the card shows that form under **Using an older galopin?**.

The computer appears under **On your computers** as soon as `galopin run` connects. There is nothing
to approve. A computer enrolled from the command line starts with its shared folders
**off** in the chat: switch them on in Resources when you want them.

A computer that already runs a coding agent needs no second enrollment: it offers connectors as soon
as it has an `mcp.json`. To run only the connectors for one run, use `galopin run --connectors-only`.

galopin runs no browser of its own: for the assistant's browser, see [Letting Cerea use a
browser](browser-use.md). To remove galopin, see [Installing and running galopin](galopin.md).

## Stop using a computer for agents

Where you may use local connectors, a computer that also runs coding agents can keep only its connectors: under
**Computers** in the sidebar, open the computer's menu and choose **Stop using for agents**. Running sessions and terminals stop, or, if the computer is
offline, stop when it next connects. Its schedules are switched off, and the computer shows as
**Connectors only**. Its sessions are not deleted. To turn agents on again, press **Use for agents**
on its card in **Resources → Connectors**; schedules stay off until you switch them on.

A computer enrolled with `--connectors-only` has no such button: enroll it again without that flag to
add coding agents.

## Remove a computer

In **Resources → Connectors**, **Remove computer** on the computer's card removes it from Cerea: its
connectors leave your chats, and it must be enrolled again to come back. On a computer that also runs
coding agents, removing it ends those agents too. The question before it says what stops working, and
says so when the computer is the Cerea desktop app's: that one shows as offline when the app is not running,
and is connected again in the app. A cloud environment has no button here: delete it in
**Computers** in the sidebar or on the Computers page, which removes its container as well.

Cerea also asks where you sign in to end that computer's sign-in, also when the computer is off. Whether
and when that ends it depends on that provider (one without a revocation endpoint is not asked), so if the
computer is lost, end the sign-in there too. For a [browser extension](browser-extension.md) it asks only
while the extension is connected.

Enrolling a computer again adds a new entry, so two can carry the same name. Each card says when it
was added. Adding coding agents to a connectors-only computer keeps its entry.

## `mcp.json`

Put the file in galopin's config folder, beside `credentials.json`: `~/.config/galopin/mcp.json` on
Linux, `~/Library/Application Support/galopin/mcp.json` on macOS. It is the format Claude Desktop and
Claude Code use. To use a file elsewhere, start galopin with `--mcp-config /path/to/file.json` (or set
`GALOPIN_MCP_CONFIG`; the flag wins). The same flag works on `galopin connectors list|test|login`. A
Claude Code `~/.claude.json` works too: only its top-level `mcpServers` is read.

```json
{
	"mcpServers": {
		"notes": {
			"command": "npx",
			"args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/me/notes"],
			"env": { "LOG_LEVEL": "warn" },
			"cwd": "/home/me",
			"description": "My notes folder",
			"allowedTools": ["read_file", "list_directory", "search_files"]
		},
		"crm": {
			"type": "http",
			"url": "http://127.0.0.1:9000/mcp",
			"headers": { "Authorization": "Bearer ${CRM_TOKEN}" }
		},
		"old": {
			"type": "sse",
			"url": "https://tools.example.org/sse",
			"disabled": true
		}
	}
}
```

| Entry                           | Meaning                                                                                                                                                                                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`, `args`, `env`, `cwd` | A **stdio** server: galopin starts the process when the chat opens it and talks to it over stdin and stdout.                                                                                                                                   |
| `"type": "http"` and `url`      | A server speaking MCP **Streamable HTTP** (`"streamable-http"` is accepted too), with the `headers` you list sent on every request.                                                                                                            |
| `"type": "sse"` and `url`       | A server on the older HTTP+SSE transport.                                                                                                                                                                                                      |
| `${VAR}`, `${VAR:-default}`     | Expanded in `command`, `args`, `env`, `url` and `headers` from galopin's own environment, as Claude Code does. A variable that is unset and has no default makes the entry **invalid**; the chat is told the variable's _name_, never a value. |
| `description`                   | Shown in the chat's MCP panel. Ignored by Claude.                                                                                                                                                                                              |
| `disabled: true`                | Listed in the chat but not startable. Ignored by Claude.                                                                                                                                                                                       |
| `allowedTools`                  | The computer's ceiling, below. Ignored by Claude.                                                                                                                                                                                              |

A server name is letters, digits, `-` and `_` (at most 64, starting with a letter
or digit); another name is listed as invalid. Keys galopin does not know are
ignored, so a file written for Claude works unchanged. galopin re-reads the file
when it changes (checked every few seconds): a server whose entry was removed or
changed has its open channels closed, and a changed one starts afresh the next
time the chat opens it. A file that stops parsing leaves the servers as they
were, and says why in galopin's log.

Check what galopin makes of the file without the chat:

```sh
galopin connectors list          # name, transport, state, and whether you are signed in
galopin connectors test notes    # start it, initialize, list its tools, stop it
```

## What the chat may do: `allowedTools`

When `allowedTools` is present, it is a **ceiling the chat cannot change**: galopin hides every other
tool and refuses a call to one, with the error `-32001` ("not allowed"), without forwarding it. An empty list allows no tool. Without the key, every tool is available.

Every call adds a line to `audit.log` in galopin's config folder: when, server, tool and outcome
(`ok`, `error`, `refused`). Never the arguments or the result.

## Coding agents on the same computer

A session on the computer can use its connectors too: switch them on under **Resources**, **Agents**,
**Connectors your agents may use**. galopin runs the call itself, with the same `allowedTools` ceiling
and audit line. A server that needs a sign-in is refused until you sign in. Listing a server for agents
is separate from its chat switch. The session's [permissions](agent-permissions.md)
apply as well.

## Signing in to an http server

A stdio server's secrets belong in its `env`, which never leaves the computer; an http server can take
a token in `headers`. A server that asks for **OAuth** shows as **needs login**. Click **Sign in** in
the chat: your browser goes to the provider and back, and galopin (not the chat) keeps the tokens in
`<config-dir>/galopin/connectors/NAME.json` (mode 0600) and refreshes them.

A provider that accepts only pre-registered redirect addresses cannot sign in that way. On the
computer run:

```sh
galopin connectors login crm
```

It prints a URL; the answer comes back to `127.0.0.1` on a random port, so on a remote computer open
the URL somewhere that can reach that port (for example through `ssh -L`). The server must offer
dynamic client registration.

## Lifecycle and limits

- A stdio server starts when the chat opens it and stops when the chat closes it, the link drops, or
  after **10 minutes without traffic** (the browser stays longer). Its error output goes to galopin's
  log; the last line shows in the message when it fails.
- At most **4 channels per server** at a time.
- A message over **8 MiB** does not cross: a too-large tool result is a tool error the assistant can
  read.
- A server can offer an [app](connectors.md#apps-from-a-connector), which the chat shows. A page over
  8 MiB shows the text result instead. A tool left out of `allowedTools` has no app.
- Nothing else on the computer is offered.

## Files on your computer

galopin also offers a built-in connector, `cerea-files`, for working with files. It lists **no
folders until you choose some**. Choose them in the [desktop app](agent-machines.md) (**This
computer**, **Folders**, **Add folder**, with **Allow changes** off by default) or from the command
line:

```
galopin files list
galopin files add ~/Documents            # read only
galopin files add ~/Projects --write     # the chat may also change files here
galopin files set ~/Projects --no-write
galopin files remove ~/Documents
```

The list belongs to the profile it was paired in, and works while the app or `galopin run` is running.
A folder that has gone away shows **Not found**. A coding-agent computer also lists its active
workspaces, read only. The Library folder (macOS) or AppData (Windows) is left out of a shared home
folder; to use something in it, such as iCloud Drive, share that folder itself. What the assistant
can do in these folders is in [Connectors](connectors.md#folders-you-share-from-the-desktop-app).

## Running it as a service

`galopin service install` keeps `galopin run` going (see [Installing and running
galopin](galopin.md)). A service does not read your shell profile: its `PATH` must include what the
servers' commands need (`npx`, `uvx`), and every `${VAR}` an entry uses must be in the service's
environment (on Linux, `Environment=` or an `EnvironmentFile=` with mode 0600). A changed
environment needs a restart (`systemctl --user restart galopin`); edits to `mcp.json` do not.

## If something is off

| In the chat                                   | Why                                                                                                                                                                                |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The computer is **offline**                   | `galopin run` is not running, or cannot reach the chat. `galopin auth status` shows the credential; `journalctl --user -u galopin -f` its log.                                     |
| The server is **invalid**                     | The reason is shown: an unset `${VAR}` (its name), an unknown `type`, a missing `command` or `url`, a bad name.                                                                    |
| The server is **needs login**                 | Sign in from the chat, or run `galopin connectors login NAME` on that computer.                                                                                                    |
| **Unavailable** when the chat opens it        | The process could not start or exited at once (the exit status and the last stderr line are in the message), the HTTP server could not be reached, or 4 channels are open already. |
| A tool is missing                             | It is outside the entry's `allowedTools`.                                                                                                                                          |
| A tool call fails with "not allowed" (-32001) | The same ceiling; edit `allowedTools` on the computer.                                                                                                                             |
