![Cerea](assets/brand/logo_gradient_day.svg#only-light){ .hero-logo }
![Cerea](assets/brand/logo_gradient_night.svg#only-dark){ .hero-logo }

# Cerea

Cerea is a self-hosted chat for any OpenAI-compatible endpoint, with
documents, decks and tables you edit beside the chat, Word, Excel and PowerPoint
files, knowledge bases, Python in the browser, and coding agents on your own
computers. It pairs with **Pystino**, a gateway for accounting, quotas and
redaction: each runs on its own, and together they are the intended setup.
{ .lead }

[Deploy it](deploy.md){ .md-button .md-button--primary }
[What it can do](features.md){ .md-button }
{ .hero-actions }

!!! info "For everyone"

    Start here to find the section written for you.

![Cerea: a chat with a document open in the side panel](assets/cerea-chat-light-framed.webp#only-light){ .hero-shot }
![Cerea: a chat with a document open in the side panel](assets/cerea-chat-dark-framed.webp#only-dark){ .hero-shot }

_A chat where the assistant kept a plan and handed two lookups to sub-agents._

**The name.** _Cerea_ is a Turinese _modo di dire_: a historic, affectionate
greeting that means both _buongiorno_ and _arrivederci_.

## What you can do with it

The main features in short; the [full feature list](features.md) has everything.

| Feature                                | In short                                                                                                                                                                                                                                                                                             | Read                                                                                  |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **Chat**                               | Chats over the models your gateway grants you, with web search, web fetch, memory, custom models and tool approvals                                                                                                                                                                                  | [Chat](chat.md)                                                                       |
| **Documents, decks and tables**        | The assistant writes documents, slide decks and tables you edit right in the side pane, then export to Word, PDF, PowerPoint or Excel; HTML and Mermaid pages too                                                                                                                                    | [Documents](documents.md), [Artifacts](artifacts.md)                                  |
| **Python in the browser**              | Code the assistant runs in a sandbox in your own tab, with your attachments mounted and files handed back                                                                                                                                                                                            | [Python in the browser](pyodide.md)                                                   |
| **Knowledge and projects**             | Knowledge bases searched at answer time, and projects that share instructions, documents and memory across chats                                                                                                                                                                                     | [Knowledge and projects](knowledge.md)                                                |
| **Connectors and skills**              | MCP servers the assistant can use, and `SKILL.md` instructions it loads when a task matches                                                                                                                                                                                                          | [Connectors](connectors.md), [Skills](skills.md)                                      |
| **Plans and sub-agents**               | A live plan for multi-step work, and sub-agents (including a research preset) that take on a sub-task in a fresh context                                                                                                                                                                             | [Plans and sub-agents](chat.md#plans-and-sub-agents)                                  |
| **Agents on your computers**           | Coding agents that run on your own laptop under one small binary, driven from the chat with permissions you control (Plan, Ask, Auto with an optional reviewer, Allow); your connectors, diffs, cost, delegates and schedules                                                                        | [Agent computers](agent-machines.md), [reference](agent-machines-reference.md)        |
| **Notifications**                      | A push to your phone or desktop when an agent needs you or a long run finishes, with the tab closed                                                                                                                                                                                                  | [Notifications](notifications.md)                                                     |
| **Office files and the Office editor** | The assistant creates and edits Word, Excel, PowerPoint and PDF files (native charts, designed slides, tracked changes as "Cerea assistant", a new version per reply); with an Office editor connected they open for editing in the side pane, and you and the assistant take turns on the same file | [Word, Excel, PowerPoint and PDF files](office.md), [Office editor](office-editor.md) |
| **Voice**                              | Dictation into the message box using your browser's speech recognition, switched by an administrator                                                                                                                                                                                                 | [Dictation](chat.md#dictation), [Voice](chat-admin.md#voice)                          |

## Office work, in the chat

The assistant writes documents, decks and tables that you edit right beside the chat, with a
word-processor toolbar, on a computer or a phone, and sends them to Word, PDF, PowerPoint or
Excel. It also makes and edits your Word, Excel and PowerPoint files, with tracked changes
credited to "Cerea assistant", and where an Office editor is connected they open for editing
in the same pane while you and the assistant take turns. See [Documents](documents.md) and
the [Office editor](office-editor.md).

![A chat with a one-page update open for editing in the side pane](assets/screenshots/office-document-light.webp#only-light){ loading=lazy }
![A chat with a one-page update open for editing in the side pane](assets/screenshots/office-document-dark.webp#only-dark){ loading=lazy }

## How it pairs with Pystino

Cerea works with any OpenAI-compatible endpoint, and it is built to sit in front
of **Pystino**. Every model call the chat makes carries the signed-in user's own
token, so the gateway decides, per user and per group:

- **accounting**: each call is metered to the user and the billing group they
  chose, and the chat shows them their own figures;
- **quotas**: limits per user, group or deployment are enforced by the gateway,
  not by the chat;
- **routing**: which provider serves a model, and which models, search backends
  and document readers a user is offered at all;
- **the catalogue**: the model list the chat shows is the gateway's, per billing
  group, and capabilities such as vision, tools and reasoning come from it.

Coding agents on users' computers use the same credential, so their spend lands
in the same ledger. Users, groups, prices, quotas and redaction are managed in
Pystino's console, not in Cerea; see the [reference](reference.md) for its
documentation.

## The stack

Two repositories, each solving a different problem, with the deployment in
the first. This site documents the chat:

| Part               | What it is                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| **Cerea**          | this repository: the chat, and **galopin**, the agent that runs on a user's own computer (`agent/`)      |
| **Pystino**        | the gateway and its console: every model call, its accounting, quotas, redaction and access              |
| **The deploy kit** | the deployment (`kit/` here): one `compose.yaml`, a documented `.env.example` and a `./configure` script |

With Pystino, each call the chat makes carries the signed-in user's own
token, so quotas and billing are theirs; elsewhere on this site, "the gateway"
means Pystino. Pystino has its own documentation; this site links to it from the
[reference](reference.md) page rather than repeating it.

### Cerea architecture

![Cerea architecture: the user works in Chat and Agents; Chat reaches tools through the MCP broker, which connects remote MCP servers and the connectors a user's laptop exposes through galopin --connectors-only; Agents is the web client for opencode and goose running under galopin on a remote development server, which also gets MCPs through galopin.](assets/architecture/cerea-architecture.svg)

The editable source is [`cerea-architecture.excalidraw`](assets/architecture/cerea-architecture.excalidraw) (open it at excalidraw.com).

!!! tip "Three ways to run it"

    The whole stack from the deploy kit, the chat without the kit, or the
    chat without Pystino at all — each a supported path with a different
    feature set. [Deploying](deploy.md) lays them out side by side.

## Which section is yours

| If you are…              | Read                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **using** the chat       | _Using Cerea_: [Chat](chat.md), [Artifacts](artifacts.md), [Documents](documents.md), [Python in the browser](pyodide.md), [Skills](skills.md), [Knowledge and projects](knowledge.md), [Connectors](connectors.md), [Notifications](notifications.md), [Office files](office.md), the [Office editor](office-editor.md) and [Agent computers](agent-machines.md) for the coding agents you pair from your own laptop |
| **running** a deployment | _Operating Cerea_: [Deploying](deploy.md), [Configuration](configuration.md), [Administering the chat](chat-admin.md), [Setting up the Office editor](office-editor-setup.md) and [The `/code` panel](code-panel.md); the [headless browser](browser.md) is an optional add-on                                                                                                                                        |
| **changing** the code    | _Development_: [toolchains, git hooks, tests, CI and releasing](development.md)                                                                                                                                                                                                                                                                                                                                       |
| looking something up     | _Reference_: the [wire protocol, upstream docs and the rest of the stack](reference.md)                                                                                                                                                                                                                                                                                                                               |

Every page opens with a one-line note saying who it is for.

## Upstream

Cerea began as a fork of [huggingface/chat-ui](https://github.com/huggingface/chat-ui)
(Apache-2.0), with its history intact, and is now mostly a hard fork.
`docs/source/` in the repository is **upstream's** documentation, kept as
upstream wrote it; parts of it do not apply to Cerea, and it is not part of
this site. The [NOTICE](https://github.com/paoloviviani/Cerea/blob/main/NOTICE)
records the attribution, and Cerea is licensed under the
[Apache License 2.0](https://github.com/paoloviviani/Cerea/blob/main/LICENSE).
