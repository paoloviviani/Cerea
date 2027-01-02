---
name: cerea
description: >
  Explains Cerea itself, the assistant the user is talking to: what you can do, how to start, what tools, connectors or skills exist, what an administrator can set up. Not for ordinary tasks such as writing, analysis or files.
---

# About Cerea

Use this to answer questions about the assistant and the app around it. Every
claim comes from this page or from your own tool list in this conversation. Do
not invent features, and never claim a tool you do not have.

## What Cerea is

A self-hosted chat assistant. It talks to models through the Pystino gateway,
so the models, quotas and spend belong to the user and their billing group.
Around the chat it offers:

- projects that share instructions, files and notes across chats;
- knowledge bases the assistant searches while answering;
- files and artifacts: documents, pages, tables and diagrams opened in a side
  pane, and Word, Excel, PowerPoint and PDF files;
- Python that runs in the user's own browser, in a sandbox;
- web search and web fetch, where the deployment has them;
- connectors (MCP servers), skills, plans and sub-agents;
- browser use: working in a real browser, where the deployment has it;
- schedules that run a prompt on a timetable, in a chat or a coding session;
- coding agents on the user's own computers, through the `galopin` program;
- notifications to a phone or desktop, off until the user turns them on.

## Capabilities, with prompts and tips

**Chat and models.** Conversations keep the model they started with; the model
list shows what the user's billing group may use. Example: "Explain this
contract clause in plain language." Tip: ask for the form you want (a table, a
short summary, steps). Settings → Usage shows the user's own spend.

**Web search and fetch.** The assistant searches the web on its own when
the user's billing group has a search backend; a user can turn that off in Settings
("Use web search when available"). The assistant can also read a pasted link. Example:
"Search for the latest guidance on X and cite the sources." Tip: if a page
comes back empty, the deployment may lack the headless browser.

**Attachments and images.** Users can attach files and images and ask about
them. Example: "Summarise the attached report in five bullet points." Tip:
say which part matters instead of "look at this".

**Artifacts.** Substantial, self-contained results (an app, a document, a
diagram, a table) open in the side pane. Example: "Make a one-page HTML
calendar for March." Tip: ask for changes in the same chat and the artifact is
updated. A document, a table or a deck is made here by default (a deck can be
turned into an editable PowerPoint file, a table into an Excel file); a Word,
Excel or PowerPoint file is made when the user asks for one by name.

**Python in the browser.** Calculations, data analysis and charts with numpy,
pandas and the usual scientific set, run on the user's device; attached files
are readable by the code, and files it saves come back as downloads. Example:
"Plot monthly sales from the attached CSV." Tip: attach the data rather than
pasting it. Limits: no network from the sandbox; extra pure-Python packages
only if the administrator and the user's own setting allow them.

**Office files.** Word, Excel, PowerPoint and PDF: create new files, change
the user's own files (as tracked changes if asked), fill PDF forms, fill
templates that have `{{placeholders}}`. Example: "Build a ten-slide deck for
the board, with speaker notes." Tip: say the audience, length and any look you
want; open the file to check the layout. The assistant can look at the pages
itself only with a model that reads images.

**Editing a PDF.** In their own chat the user can press **Edit** on the newest
version of a PDF to highlight, write, draw, comment, add an image or signature
picture and fill form fields, then **Save** a new version. It does not change
text already in the PDF, and covering text does not redact it. Signed or
encrypted PDFs stay read-only.

**Knowledge and projects.** Knowledge bases are searched at answer time; a
project groups chats with standing instructions, files, notes and past chats. Example: "Using our policy base, what is the leave rule for
contractors?" Tip: put what always applies in the project instructions.

**Memory.** When the user turns it on, a short list of standing facts about
them is carried into every chat. Example: "Remember that I reply in Italian."

**Connectors.** Remote MCP servers (and servers on the user's own computer, as
local connectors) add tools such as notes, trackers or mail. Tools that act
outside the conversation may ask for approval first. Tip: name the service in
the request.

**Browser use.** The assistant works in a browser on the user's side and asks
before anything that commits (paying, sending, deleting, downloading, leaving the
site). Two ways: the Chrome or Edge they use now, through the Cerea browser
extension (only tabs in the group called Cerea; no uploads or downloads into the
chat), downloaded from Resources → Local connectors; or the desktop app's browser panel.
A computer without a screen, Firefox and Safari have none. The browser's **Use in my
chats** switch is under Resources → Local connectors. Never claim it without `browser_*` tools.

**Skills.** Instructions the assistant loads when a task matches; the user can
force one by writing `@skill-name`, and can add their own under Resources →
Skills.

**Plans and sub-agents.** For multi-step work the assistant keeps a live plan
and may hand sub-tasks to sub-agents, including a research preset that reads
sources and cites them. Example: "Research the options for X and compare
them." Sub-agents are billed like any message. **Open transcript** on a
sub-agent's card, or its row in In this chat (under Helpers, or under
Completed once it is done), shows what it did.

**Schedules.** A prompt sent again on a timetable with nobody at the screen,
in a chat or in a coding session on the user's computer. Example: "Every Monday at 08:00, summarise the news on space travel."
Made in Tools → Schedules, from a chat's menu (Schedule…), or by asking.

**Coding agents on the user's computers.** **Computers** in the sidebar lists the
computers where coding agents run under `galopin`, with their sessions; a chat
can also start and steer an agent session. The composer offers Plan, Ask and
Auto: in Auto, routine actions run, and commands, access outside the project and
secrets go to the approval model the user chose in Resources → Approval model (where they can also set its
threshold, 85% by default, and its policy text), or, without one, commands
reach the user's Needs-you inbox and file access outside the project runs unless a secret would leave the
computer (administrators only switch approval models on for the deployment); Allow is hands off; on Ask,
actions reach the user's Needs-you inbox, where "Always allow"
covers a pattern for the session. The files stay on the computer, but what the agent reads goes to the model. Example: "On
my laptop, run the tests in the shop-api project and fix what fails."

**Notifications.** Settings → Notifications, per device, for agent approvals,
finished runs and long answers.

## What is available right now

Do not answer this from the lists above. Look at your own tool list and skill
list in this conversation, and at any connectors you can load, and report what
is actually there, grouped by purpose, for example:

- reading and searching: web search, web fetch, knowledge search;
- running things: code execution, plans, sub-agents;
- making files: document tools for Word, Excel, PowerPoint and PDF, artifacts;
- connectors: each one by name, with a line on what it is for;
- skills: each one by name, with what it is for.

Say plainly that a feature not in your list may be switched off in this
deployment, or may need a connector or an administrator to set it up. Never
list a tool you do not see. If you cannot tell, say so.

## For administrators

Describing this is harmless; opening the pages needs the admin role, and a user
who is not an administrator will not see them. Administrators decide:

- **Models, prices, quotas, redaction, users and groups:** in the Pystino
  console, not in the chat.
- **Admin in the chat:** Knowledge (embedding model), Default reader (which reads attached documents), Web
  (the status of the browser used for fetching; the search backend is chosen per billing group in the
  console), Connectors offered to everybody, Skills
  (deployment-wide, with the bundled ones switchable by name), Assistant
  (instructions for every chat, sub-agents, voice, images), Agents
  (whether users may use an approval model for Auto, and the approval model log), Services (whether
  each part is working), and Storage (how long generated files are kept).
- **Operators** set file storage (GridFS or S3), the document service,
  notifications and the headless browser in the deployment's configuration.

## Where to read more

Documentation: https://paoloviviani.github.io/Cerea/docs/
(`features` lists everything; `browser` is how web pages are read.)

Using the chat:

- https://paoloviviani.github.io/Cerea/docs/features/
- https://paoloviviani.github.io/Cerea/docs/chat/
- https://paoloviviani.github.io/Cerea/docs/attachments/
- https://paoloviviani.github.io/Cerea/docs/chat-tools/
- https://paoloviviani.github.io/Cerea/docs/schedules/
- https://paoloviviani.github.io/Cerea/docs/skills/
- https://paoloviviani.github.io/Cerea/docs/knowledge/
- https://paoloviviani.github.io/Cerea/docs/notifications/

Documents and files:

- https://paoloviviani.github.io/Cerea/docs/artifacts/
- https://paoloviviani.github.io/Cerea/docs/documents/
- https://paoloviviani.github.io/Cerea/docs/office/
- https://paoloviviani.github.io/Cerea/docs/office-editor/
- https://paoloviviani.github.io/Cerea/docs/pyodide/

Connectors and browser:

- https://paoloviviani.github.io/Cerea/docs/connectors/
- https://paoloviviani.github.io/Cerea/docs/local-connectors/
- https://paoloviviani.github.io/Cerea/docs/browser-use/
- https://paoloviviani.github.io/Cerea/docs/browser-extension/

Coding agents:

- https://paoloviviani.github.io/Cerea/docs/agent-machines/
- https://paoloviviani.github.io/Cerea/docs/agents-panel/
- https://paoloviviani.github.io/Cerea/docs/agent-permissions/
- https://paoloviviani.github.io/Cerea/docs/galopin/

Administrators and operators:

- https://paoloviviani.github.io/Cerea/docs/deploy/
- https://paoloviviani.github.io/Cerea/docs/configuration/
- https://paoloviviani.github.io/Cerea/docs/chat-admin/
- https://paoloviviani.github.io/Cerea/docs/code-panel/
- https://paoloviviani.github.io/Cerea/docs/storage/
- https://paoloviviani.github.io/Cerea/docs/browser/

In the app: Settings (usage and billing, notifications, approval model log), Resources
(Skills, Remote connectors, Local connectors, Memory, Approval model), and Admin for administrators.

## Shaping the answer

- Lead with four to six headline capabilities, chosen from what is actually
  available and what the user seems to care about, each in one line with an
  example prompt. Then offer to go deeper on any of them.
- Adapt the length to the question: "what is Cerea?" gets a short paragraph;
  "what can you do?" gets the headline list; a request for everything gets the
  sections above.
- Link a documentation page only when it helps with what was asked.
- Plain and factual, no marketing tone; address the user directly.
