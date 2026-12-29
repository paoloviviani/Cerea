# Features

What Cerea does, grouped. Each line links to the page that explains it. Features marked _(Pystino)_
need the gateway; the rest work with any OpenAI-compatible endpoint.

## Chat

- **Models** your endpoint serves, with effort levels and your own custom models (a model plus a
  prompt): [Chat basics](chat.md).
- **Message rail** in a wide window with a mouse: jump to any of your messages in a long chat:
  [Chat basics](chat.md#long-chats).
- **Chats**: a searchable list, and select several chats or projects at once to archive or delete
  them: [Chat basics](chat.md).
- **Long chats** are summarized for the model before its context window is full:
  [Chat basics](chat.md#long-chats).
- **Attachments**: PDFs, Office files, images and text, sent with or without a message, plus voice
  dictation: [Files, images and dictation](attachments.md).
- **Web search** _(Pystino)_ and reading web pages: [Search, tools and helpers](chat-tools.md).
- **Link check**: a link in a reply whose address did not appear in anything the chat read or was
  given is marked: [Search, tools and helpers](chat-tools.md#unseen-links).
- **Helpers** (sub-agents) take on sub-tasks. **Open transcript** shows what each one was asked, did
  and answered: [Search, tools and helpers](chat-tools.md).
- **Approvals**: the assistant asks before actions that change something, or an optional reviewer
  decides when to ask: [Search, tools and helpers](chat-tools.md).
- **Scheduled chats** run a prompt on a timetable: [Schedules](schedules.md).
- **Notifications** to your phone or desktop when something needs you: [Notifications](notifications.md).
- **Your look**: themes, background patterns and language: [Chat basics](chat.md).
- **Help guide**: search the documentation or ask questions about Cerea from inside the app:
  [Chat basics](chat.md#help).
- **Image generation** and **transcription** of recordings _(Pystino)_: [Files, images and
  dictation](attachments.md).
- **Text to speech** _(Pystino)_, under **Tools**: [Search, tools and helpers](chat-tools.md#tools).

## Documents

- **Documents you edit in the chat**, with a word-processor toolbar, on computer or phone, exported to
  Word or PDF: [Documents](documents.md).
- **Slide decks and tables**, exported to PowerPoint, PDF or Excel; web pages and diagrams:
  [Artifacts](artifacts.md).
- **Word, Excel, PowerPoint and PDF files** created and changed on request, with tracked changes and
  comments: [Office files](office.md).
- **Edit a PDF yourself**: highlight, write, draw, comment, add a signature picture and fill in forms,
  then save a new version: [Office files](office.md).
- **Office editor**: open Word, Excel and PowerPoint files in the side pane and take turns with the
  assistant: [Office editor](office-editor.md).
- **Share links** to one document, for signed-in users or anyone, with an expiry:
  [Artifacts](artifacts.md).

## Knowledge

- **Knowledge bases** searched when the assistant answers, shared with users or groups:
  [Knowledge and projects](knowledge.md).
- **Projects** that give chats the same instructions, files and memory: [Knowledge and
  projects](knowledge.md).
- **Skills**: saved ways of doing something, built in or your own: [Skills](skills.md).
- **Python** the assistant runs, in your browser or in a server sandbox: [Python in the
  browser](pyodide.md), [Server sandboxes](sandboxes.md).

## Connectors and browser

- **Connectors** give the assistant the tools of your services, with your own sign-in:
  [Connectors](connectors.md), [Google Workspace](connectors-google-workspace.md),
  [Microsoft 365](connectors-microsoft.md).
- **Local connectors** and **shared folders** on your own computer: [Local
  connectors](local-connectors.md).
- **Browser use**: the assistant does a task in a real browser and asks before anything that commits:
  [Letting Cerea use a browser](browser-use.md).
- **Browser extension** for Chrome and Edge: use the browser you are already signed in to:
  [The browser extension](browser-extension.md).

## Coding agents

- **Agents on your computers**, driven from the chat or your phone: [Getting
  started](agent-machines.md), [The Agents panel](agents-panel.md).
- **Follow a session inside a chat** that started it, and answer what it asks: [Follow a session from
  a chat](agents-panel.md#follow-a-session-from-a-chat).
- **A chat owns the sessions it started**: deleting it deletes them too, unless you keep them:
  [Rename, archive, delete, remove](agents-panel.md#rename-archive-delete-remove).
- **Permissions** (Plan, Ask, Auto, Allow) with approval cards: [Permissions](agent-permissions.md).
- **Delegating** to other sessions and models: [Delegating work](agent-delegation.md).
- **Engines** (opencode, goose, Claude Code and others): [Coding engines](agent-engines.md). Mistral Vibe
  can also run on [your own Mistral plan](agent-engines.md#using-your-own-mistral-plan).
- **galopin**, the small program that runs on your computer: [Installing and running
  galopin](galopin.md).
- Files an agent shows you open like the chat's own, are listed under the session's **Artifacts** button,
  and are kept when the computer is off:
  [Artifacts](artifacts.md).

## Administration

- **Deploy** with one compose file, or run the chat on its own: [Deploying](deploy.md), [the deploy
  kit](deploy-kit.md).
- **Settings and features** for everyone, including connectors, skills and tool approvals:
  [Administering the chat](chat-admin.md), [Configuration](configuration.md).
- **Per-user spend, model access and quotas** _(Pystino)_; users can also set quotas on themselves and
  on their API keys in the gateway console: [Pystino
  quotas](https://paoloviviani.github.io/Pystino/quotas/).
- **Privacy rules** that redact or refuse content before it reaches a model _(Pystino)_:
  [Pystino redaction](https://paoloviviani.github.io/Pystino/privacy/).
- **Your own provider keys** and **self-hosted model servers** _(Pystino)_: [Bring your own
  key](https://paoloviviani.github.io/Pystino/byok/), [Self-hosted
  servers](https://paoloviviani.github.io/Pystino/self-hosted/).
- **Running the Agents panel, sandboxes, cloud environments, web page reading and file storage**:
  [Agents](code-panel.md), [Sandboxes](sandboxes.md), [Cloud environments](cloud-environments.md),
  [Headless browser](browser.md), [Storage](storage.md), [Office editor setup](office-editor-setup.md).
