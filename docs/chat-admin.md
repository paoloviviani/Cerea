# Administering the chat

!!! info "For administrators"

    The Admin screens in the chat: what each setting decides, its default and what follows.

The chat's **Admin** area sets what the chat does for everybody. Providers, models, prices, quotas,
redaction, users and groups are run in the gateway console.

## Who sees it

**Admin** in the user menu appears only to users the gateway lists as administrators, signed in
through the identity provider. Others who open `/admin` are told the area is for administrators. Every
change is checked again on the server.

## The screens { #the-sections }

| Screen                                  | Sets                                                                                                                                                                                                            |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Knowledge](#knowledge)                 | embedding model, passages, reindexing                                                                                                                                                                           |
| [Web](#web)                             | web search, how web pages are read                                                                                                                                                                              |
| [Connectors](#connectors-for-everybody) | connectors for everyone                                                                                                                                                                                         |
| [Skills](#skills)                       | skills for everyone                                                                                                                                                                                             |
| [Assistant](#assistant)                 | one screen each: instructions, sub-agents, tool approvals, code mode, long chats, browser use, starter suggestions                                                                                              |
| Models and media                        | one screen each: [model for titles](#model-for-titles), [hidden models](#hiding-a-model-from-the-chat-picker), [default reader](#default-reader), [voice & audio](#voice), [images](#images), [slides](#slides) |
| [Agents](#agent-auto-approval)          | approval models for coding agents                                                                                                                                                                               |
| [Storage](#storage)                     | how long produced files are kept, versions per artifact                                                                                                                                                         |
| [Shared links](#shared-links)           | every shared artifact link, sharing on or off                                                                                                                                                                   |
| [Services](#services)                   | whether each part is working                                                                                                                                                                                    |

**Administration** opens on a list with the current values, a menu on the left on a wide window; each row
is one screen, and **Back to chat** is on all of them. Switches and choices are saved at once, for
everybody; text is saved with **Save**. Letting chat tools run without asking, and ending **Never expire**,
ask you to confirm first.

Most settings are saved by the chat and override the environment variable named here. Many need
`ENABLE_CONFIG_MANAGER=true`; without it they can only be set in the environment, and the screen says so.
Changes apply to the next message anyone sends, except where noted.

## Knowledge

Hidden when `CHAT_KNOWLEDGE_ENABLED=false` (on by default), which also removes the Knowledge screen and
the project and composer features.

**Default embedding model.** Used for new knowledge bases. Users may choose another for each base.
Changing it touches **no existing base**: each keeps the model it was indexed with, is tagged **older
model**, and **Reindex** beside it brings it up to date, billed to whoever presses it. If the gateway
has no embedding model, create one in the console first.

**Characters per passage** and **Overlap** (capped at a third of the passage) apply to new bases only.
**Changes** keeps a history of who moved the default.

### Embedding prefixes

**Query prefix** and **Passage prefix** are optional text added before each search query and each
passage sent to be indexed. Both are empty by default. Some models are more accurate with them; **Use
the prefixes this model expects** fills the fields for a recognised model:

| Model       | Query prefix                                                | Passage prefix      |
| ----------- | ----------------------------------------------------------- | ------------------- |
| e5          | `query: `                                                   | `passage: `         |
| bge v1.5    | `Represent this sentence for searching relevant passages: ` | none                |
| nomic-embed | `search_query: `                                            | `search_document: ` |

Each is at most 200 characters. Changing the **passage prefix** means reindexing (bases are tagged
**older prefix**). Changing the query prefix does not.

### Storage and search for knowledge

- **Search** combines meaning and exact words. `CHAT_KNOWLEDGE_HYBRID=false` searches by meaning
  alone.
- **Passages** live in PostgreSQL with pgvector (`CHAT_PG_URL`; the deploy kit creates it). Use
  pgvector **0.8.2 or later** (it fixes CVE-2026-3172). Bases, documents and sharing live in MongoDB.
  Back up both ([deploy kit](deploy-kit.md)).
- **Reading** goes through the gateway. The bundled extractor runs locally, so documents stay in your
  deployment unless you configure a remote OCR model.
- There is no reranking step. Model weights for document conversion are not bundled.

### Wide embedding models

The store indexes 384 to 3072 dimensions. A wider model (for example `qwen3-embedding-8b`, 4096) is cut
down only if it is a Matryoshka model: Qwen3 Embedding, OpenAI `text-embedding-3-small` and `-large`,
Nomic Embed Text v1.5 and v2, Jina Embeddings v3 and v4, mxbai-embed-large or Snowflake Arctic Embed L
v2. Documents of any other wide model fail with a message naming the width: pick another model.

## Web

### Web search

Which search backend a chat uses is set for each billing group on the gateway console's **Web search**
page, not in Cerea. The card shows what your own billing group uses and, where this server has the
console, links to that page. Users in a
group with web search off have no web search in chats, even with a personal grant to a backend, and see
the setting greyed out. Each search is metered to the user.

### Fetching a URL

Pages are read with a plain request. When `PLAYWRIGHT_WS_ENDPOINT` is set, pages that come back empty,
blocked or as a consent notice are read in the [headless browser](browser.md), and so are URLs a user
pastes. The screen shows whether it is reachable.

Fetching refuses private, loopback, link-local and mesh VPN addresses, so a page or a model cannot
reach internal services. `CHAT_FETCH_ALLOW_INTERNAL_NETWORKS` allows `10.0.0.0/8` and `100.64.0.0/10`
([Configuration](configuration.md)). Connectors are not bound by this rule.

## Connectors for everybody

The screen lists the connectors the deployment provides: those in `MCP_SERVERS` (edit their address and
key in `.env`) and those you add here. Each user signs in to a connector that needs it themselves.

**Offered as:**

- **On** (the default, including `MCP_SERVERS`): on for everyone, users can switch it off.
- **On, locked:** on for everyone, nobody can switch it off.
- **Off:** offered to nobody.

**Review this screen after an upgrade.** Set what you do not want everybody to have to **Off**.

**Always loaded** puts a connector's tools in every request. Normally the assistant sees one line per
connector and loads tools when needed. It adds length to every message, so use it only for what nearly
every chat needs.

**Apps from connectors** (interactive pages a connector can show): **Off**, **Only connectors provided
here** or **All connectors** (default). Each connector also has **Allow apps from this connector**.
`MCP_APPS` is the environment default.

**Adding one.** The address must be `https`; a connector added here may use `http` if its host is in
`MCP_INTERNAL_HOSTS`. The **Description** is what the assistant reads to decide when to use it.
**Authentication:**

- **Automatic** or **None**.
- **Shared access key:** every account uses the one credential, and Cerea cannot tell them apart.
- **Each user provides their own key:** set the header (`Authorization` sends `Bearer <key>`) and help
  text for users. Users add their key under **Resources → Remote connectors**, Built-in connectors; until then the
  connector is not used in their chats. You see only how many added one. Removing the connector removes
  every key. This mode cannot be set in `MCP_SERVERS`.

**Check** lists the connector's tools (with a **Test key** you can type once), and asks a connector
without a sign-in whether it needs one now. For connectors users
sign in to, **Re-check** asks again how they sign in and **Add app details** takes a client ID and
secret from providers that do not register apps themselves. Changing such a connector's address signs
everybody out of it. Do not put a key in the address.

Every change applies from the next message. See [Connectors](connectors.md) for what users see.

## Skills

Manage skills everyone gets: add, edit, disable or delete them, and restore a shipped one. See
[Skills](skills.md#managing-skills). `CHAT_SKILLS_DISABLED` (comma-separated names) switches skills off
in the environment.

## Assistant

### Assistant instructions

Up to 4,000 characters added to **every chat's instructions, before each user's own**. Empty by
default. Chat titles and coding agents never get them; [helpers](chat-tools.md#helpers) do, so write
rules that suit their short reports too.

**Show these instructions to users** (on by default) lets users read them in Settings, marked "From
your administrator". Off, they still apply. Variables: `ADMIN_INSTRUCTIONS`,
`ADMIN_INSTRUCTIONS_VISIBLE`.

### Sub-agents

**Allow sub-agents** (on by default) offers `delegate` and `research` to models that can call tools.
Each helper makes its own model calls, billed to the user, up to 100 tool calls or 30 minutes and with
no token limit of its own, so a single message can cost much more; gateway quotas still apply. Helper
time does not count against `CHAT_TURN_MAX_MINUTES`. Off, they are removed from every chat. Variable:
`CHAT_DELEGATION`.

[Background tasks](chat-tools.md#background-tasks) need helpers on and scheduling on.
`BACKGROUND_TASKS_MAX_PER_USER` caps running ones (default 3).

### Tool approvals in chat

Users have **Ask** and one more choice. Ask asks before anything that writes or acts; reading from
connectors marked read-only always goes ahead. You choose **the chat's second option**:

- **Allow** (default): calls run without a card, except the ones that always confirm (below).
- **Auto:** a decision model, the approval model, checks each call that would open a card. It runs the call if it is sure
  enough; otherwise the user gets the card. It never refuses on its own.

For Auto set, for everyone, the **Decision model**, **Allow at or above** (0.50 to 0.99, default 0.85)
and the **Policy** (with **Use the default policy**). Anything that is not a clear answer (no sign-in,
used-up quota, timeout, three failures in a row, 300 checks an hour) sends the call to the user. A
saved policy of your own does not follow later changes to the default.

- The approval model's calls are billed to the user and use up to about 5,000 input tokens each.
- **What the approval model's provider receives:** the call and its arguments, the chat's title, what the
  user typed, where each web address in the call came from, and the recent calls. Tool results are not
  sent. A request the model finds too large is sent once more with less of the calls, never of what the
  user typed; if that is still too large, the call comes to the user as a card.
- Cards that always confirm (images when you require it, browser actions that pay, send or the like,
  and a schedule proposed in a scheduled reply that goes on after its card is answered) never go to the approval model. Creating a schedule otherwise does, like any other action, but an "allow for this chat" never covers it.
- In [helpers and background tasks](chat-tools.md#helpers) and [scheduled chats](schedules.md), a call
  it sends on goes to the user's card, except in a schedule, where it is not run.

`CHAT_AUTO_PERMISSIONS=false` turns every approval model off; cards then go to users.

An approval card left unanswered is denied after one hour (`MCP_ELICITATION_TIMEOUT_MS`).

### Code mode

**Allow code to call tools** (on by default, only where code runs in a
[server sandbox](sandboxes.md)) lets the assistant's code call the chat's tools. Each call passes the
same checks and approval cards. Variable: `CHAT_CODE_MODE`.

### Long chats

A long chat is summarized for the assistant when it reaches a share of the model's context window:
80 per cent unless you set another number from 30 to 90, or a little earlier if the reply needs the
room. Users still see every message. Coding agents and background tasks are not summarized. It applies
to every model whose context window is known; there is no off switch. Variable:
`CHAT_COMPACTION_PERCENT`. The deploy kit does not pass it to the chat by itself: set the number
here, or the variable in `compose.override.yaml`.

### Browser use

**Allow browser use** (off by default) lets the assistant do tasks in a real browser on a user's own
computer, signed in as they are; it asks before anything that pays, sends, deletes, publishes,
downloads or sends a form to another site. Opening another site does not ask, so the list of sites
the browser may not use is what limits where it goes. That list checks the address asked for, not
where the site then redirects. A download asks when the link is marked as one; a page or a link that
answers with a file downloads it without asking. It also needs local connectors. See
[Browser use](browser-use.md).

- **Largest file (MB):** what the browser may download into a chat (100 by default,
  at most 1024; documents and recordings over 30 MB are not kept).
- **Sites that need no approval:** one per line. Actions there run **without asking**.
- **Sites the browser may not use:** one per line, refused.

Variables: `CHAT_BROWSER_ENABLED`, `CHAT_BROWSER_MAX_FILE_MB`, `CHAT_BROWSER_SITES_ALLOW`,
`CHAT_BROWSER_SITES_DENY`.

### Voice & audio { #voice }

**Dictation** sets the composer's microphone:

- **Browser:** the browser's speech recognition. Chrome, Edge and Safari may send audio to their
  vendor; your deployment never receives it. Firefox shows no button.
- **Transcription model:** recorded and transcribed through the gateway as the user, metered per user,
  **not screened by redaction**. Works in Firefox.
- **Off:** no button.

**Transcription model** also transcribes [audio attachments](attachments.md#audio). Chosen here, else
`CHAT_TRANSCRIPTION_MODEL`, else the first one each user may use; grant it to groups in the console.
`CHAT_DICTATION` is the environment default. A deprecated `TRANSCRIPTION_BASE_URL` setup sends
dictation with the deployment's key, not the user's ([Configuration](configuration.md)).

**Speech** (**Tools → Speech**) has no setting here: grant a speech model to the groups in the console.
[`CHAT_SPEECH_MODEL`](configuration.md#speech) names the default.

### Images

Choose what draws [pictures](attachments.md#images). Each image is billed to the user, the prompt
passes redaction, and the file is a chat file (so retention applies).

- **Image model:** else `CHAT_IMAGE_MODEL`, else the first image model each user may use. A named model
  is offered only to users granted it. **Available to your account** says whether you can use it.
- **Ask before generating images** (off by default): generating shows an approval card, even for users on
  Allow, until they allow it for that chat. Scheduled runs then cannot make images.
- Limits: 4 per answer, about one megapixel, prompts up to 4,000 characters, 20 MB per image.

### Slides

An optional brand for [slide decks](artifacts.md#slides): **Accent colour**, **Font** (four system
fonts) and **Logo** (PNG, JPEG, WebP, GIF or SVG under 300 kB). Off until set; decks may use it but are
not forced to. Environment only: `CHAT_SLIDES_DEFAULTS`, for example
`{"accent":"#0a7e8c","font":"serif"}`.

### Model for titles

With **Automatic** (default), each chat's title is written by the model the chat runs on. You can
choose one model for all titles instead, or set `TITLE_MODEL`. `TASK_MODEL` does not write titles.

Only public models can be chosen, because titles are written for every user. A gateway that does not
say which models are public allows all of them. If the saved model is not public or is no longer
available, Automatic applies.

The title is billed to the chat's user. If none can be written, the chat takes its first words and
tries again later.

### Models hidden from the chat picker { #hiding-a-model-from-the-chat-picker }

Hides a model from users' pickers while it stays usable for tasks such as titles. Chats already on it
keep working; nobody can newly choose it. It is not access control: access is still granted per group,
and the gateway's own model list still shows it. The default model cannot be hidden. Environment-only
deployments set `HIDDEN_MODELS`.

### Default reader

**Administration → Default reader**, under **Models**, with knowledge on or off. It reads the PDFs and
images that users attach to a chat or put in a knowledge base. You set the reader for everyone. A choice
of another reader appears only for users whose own provider serves one, which Pystino does not offer yet.
**Choose one that handles scans.** `CHAT_OCR_MODEL` in the environment fixes it.

- A reader that is not on this server sends every document it reads to its provider.
- Word, Excel, PowerPoint, OpenDocument and e-book files always go to a **local reader** (a gateway
  model flagged `local`), never to a remote OCR model. With none, those files fail with "No reader for
  Word documents is configured".
- If the reader is restricted to a group, users outside it fall back to the local reader; with none,
  their PDFs are stored without text.
- With `CHAT_OCR_BASE_URL` and no gateway, only PDFs are read.
- The standalone **Extraction** tool still lets every user pick any reader they may use.

### Starter suggestions

**Show starter suggestions on the new chat screen** (off by default): four suggestions above the message
box on a desktop, never on a phone. Environment default: `STARTER_SUGGESTIONS`.

## Agents

There are two switches: **Let users use an approval model for Auto** and **Allow models outside Pystino**.
For the first, each user chooses their own model, or none,
in **Resources**, under **For your agents** ([Permissions](agent-permissions.md)). There they also set
how sure it has to be and its policy text. Which kinds of action go to it is fixed.

### Agent auto-approval

- **Off:** nobody's approval model runs, and Auto does what it does without one: commands and secrets come to
  them, and other outside access follows the secret rules.
- **On:** each user who chose an approval model has it decide commands, access outside the project and secrets.

The approval model is called with the computer owner's background access and billed to them, so for a user without
it the card comes to them. They need a gateway. The provider sees command text and file paths from users' computers,
a secret typed into a command included. It never judges writes into `.git`, repeated actions, anything naming the
agent's own configuration, or calls to a user's other computers. With a model chosen it is the only check on a
secret leaving a computer ([Permissions](agent-permissions.md#auto)). The **Approval model log** (90 days) is here
for everyone and under **Settings → Approval model log** for each user.

`CHAT_AUTO_PERMISSIONS=false` turns the whole feature off. `AUTO_REVIEW_TIMEOUT_SECONDS` (default 20)
bounds one call to the approval model, and `AUTO_REVIEW_WATCHDOG_SECONDS` (default 60) is how long a held notification
waits.

### Models outside Pystino { #models-outside-pystino }

**Allow models outside Pystino** (off by default) lets users pair a computer with **Force Pystino models** off,
and have its agents use their own settings, providers and accounts. What an agent sends to those
accounts does not pass through Pystino: no quotas, privacy rules or costs there. It needs a
gateway; without one there is nothing to force and the switch is not shown.

While it is off, computers use your gateway's models only, also one paired with the option off and one
with an older galopin: Cerea neither offers nor accepts another model. Changing it reaches connected computers
at once: their connection closes and comes back with the new value. Turning it off stops the turns
that run on a user's own settings, on computers with this version of galopin or later.

## Storage

**Keep produced files for** sets how long files made by the assistant's code are kept: **30 days** by
default, or **Never expire**. Text artifacts and uploaded attachments live with their chat and are not
affected. Before a shorter period is saved, the screen says how many files would be deleted; they go at
the next sweep and cannot be recovered. Variable: `CHAT_FILE_RETENTION_DAYS`. Where files are stored is
set in [File storage](storage.md).

### Versions per artifact

**Versions to keep per artifact** (no limit by default). Older versions are deleted by the hourly
sweep, in every chat, and cannot be recovered. A version with an active share link is never deleted.
Variable: `ARTIFACT_MAX_VERSIONS`; **Use the environment's value** removes your setting.

### Shared links

Lists every [shared artifact link](artifacts.md#sharing-an-artifact), with **Revoke**. **Allow artifact
share links** turns sharing on or off for the whole deployment: off, the Share button is hidden and
every existing link answers "not available"; turning it on restores them. Variable:
`ARTIFACT_SHARING_ENABLED` (the screen wins once used).

## Services

Shows what the deployment runs and whether it works (**Working**, **Needs attention**, **Not working**,
**Not configured**), with **Refresh** (results are kept for 30 seconds). **Check for updates** asks
GitHub for the latest Cerea and Pystino releases when you press it; nothing is sent or checked in the
background.

## Scheduled chats

[Schedules](schedules.md) need nothing beyond the gateway and are on by default.

- `CHAT_SCHEDULES_ENABLED=false` stops all schedules (chat and agent) and background tasks, and hides
  them. Rows are kept.
- `CHAT_SCHEDULES_MAX_PER_USER` caps each user's schedules (default 20).
- **Your identity provider's client for the chat must allow refresh tokens and `offline_access`.** The
  kit's bundled Authelia does. Each browser's first sign-in shows one extra consent screen.
  `OPENID_OFFLINE_ACCESS=off` never asks for it, and then there are no chat schedules. The chat keeps
  one token per user, encrypted with `CHAT_SECRET_KEY`.
- A user who is deprovisioned or revokes access is signed out; their schedules skip runs until they
  sign in again.

## Image limits

Images sent to a model are turned upright and fitted to **2048 px** on the longest side and **3.75 MB**;
a request's images stay under 45 MB, older ones being shrunk first. To change one model's limits, set
`imageLimits` on its `MODELS` entry: `maxWidth`, `maxHeight` (256 to 8192), `maxSizeInMB` (0.25 to 20)
and `totalBudgetMB` (at most 45). A value outside these bounds makes `MODELS` invalid.

## Images in tool results

Pictures of document pages and images the assistant looks at are sent inside tool results. Some models
mishandle that. Switch **Images in tool results** off on the model's page in the console (without
Pystino, `"toolImages": false` on its `MODELS` entry): the assistant then stops looking at pages for
that model. See [Office files](office.md).

## Prompt injection

Pages, documents and connector results can contain text written to steer the assistant. Cerea marks
such content as data, not instructions, for web, document and connector tools and for retrieved
passages. This lowers the chance a model obeys it; **it does not remove it**. Not marked: skills, files
users attach and memory.

What protects you when it fails is the approval card. Keep users on **Ask** for connectors that change
things, and give connectors only the access they need.

## Searching message text

The **Chats** page searches message text with a MongoDB text index on `conversations`
(`conversations_user_text`), built **once at startup** in the background; until then only titles match.
On a large installation this takes minutes and much disk, and the index can be a sizeable fraction of
the message text, so check free space before upgrading. Dropping it turns message search off; the next
start rebuilds it.

## The console

If the deployment serves the gateway console at `/console`, set `CHAT_CONSOLE_ENABLED=true` to link it.
The link is hidden from users whose groups lack the **console** capability; administrators always have
it.
