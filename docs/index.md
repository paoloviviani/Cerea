![Cerea](assets/brand/logo_gradient_day.svg#only-light){ .hero-logo }
![Cerea](assets/brand/logo_gradient_night.svg#only-dark){ .hero-logo }

# Cerea

Cerea is a self-hosted chat and coding agents for teams. It works with any OpenAI-compatible endpoint,
and pairs with **Pystino**, a gateway for accounting, quotas and redaction: each runs on its own, and
together they are the intended setup.
{ .lead }

[Deploy it](deploy.md){ .md-button .md-button--primary }
[What it can do](features.md){ .md-button }
{ .hero-actions }

![Cerea: a chat with a document open in the side panel](assets/cerea-chat-light-framed.webp#only-light){ .hero-shot }
![Cerea: a chat with a document open in the side panel](assets/cerea-chat-dark-framed.webp#only-dark){ .hero-shot }

_A chat where the assistant kept a plan and handed two lookups to sub-agents._

**The name.** _Cerea_ is a Turinese greeting that means both _buongiorno_ and _arrivederci_.

## What you can do with it

<span id="office-work-in-the-chat"></span>

- Write [documents](documents.md), [decks and tables](artifacts.md) beside the chat, and work on
  [Word, Excel, PowerPoint and PDF files](office.md), including [editing them
  in place](office-editor.md).
- Ground answers in [your files and projects](knowledge.md), [skills](skills.md) and
  [connectors](connectors.md).
- Let the assistant [use a browser](browser-use.md), including [your own Chrome or
  Edge](browser-extension.md).
- Run [coding agents on your own computers](agent-machines.md) and answer their questions from your
  phone.

The [full feature list](features.md) has everything.

## Which section is yours

| If you are…              | Start with                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **using** the chat       | [Chat basics](chat.md), [Documents](documents.md), [Connectors](connectors.md), [Browser use](browser-use.md), [Coding agents](agent-machines.md) |
| **running** a deployment | [Deploying](deploy.md), [Configuration](configuration.md), [Administering the chat](chat-admin.md)                                                |
| **changing** the code    | [Development](development.md)                                                                                                                     |
| looking something up     | [Reference](reference.md)                                                                                                                         |

## How it pairs with Pystino

With Pystino, every model call the chat or a coding agent makes is charged to the signed-in user.
The gateway applies their model access, quotas and privacy rules, and the model list the chat shows
is the gateway's. Users, prices, quotas and redaction are managed in its console; see the
[reference](reference.md) for its documentation. Without Pystino, Cerea uses one shared key.

## The stack

| Part               | What it is                                                                 |
| ------------------ | -------------------------------------------------------------------------- |
| **Cerea**          | The chat, and **galopin**, which runs on a user's own computer             |
| **Pystino**        | The gateway and its console                                                |
| **The deploy kit** | One `compose.yaml`, a documented `.env.example` and a `./configure` script |

!!! tip "Three ways to run it"

    The whole stack from the deploy kit, the chat without the kit, or the chat without Pystino. Each
    has a different feature set: see [Deploying](deploy.md).

### Cerea architecture

![Cerea architecture: the user works in Chat and Agents; Chat reaches tools through connectors, including those on the user's computer through galopin; Agents drives coding agents running under galopin.](assets/architecture/cerea-architecture.svg)

## Upstream

Cerea began as a fork of [huggingface/chat-ui](https://github.com/huggingface/chat-ui) (Apache-2.0),
with its history intact, and is now mostly a hard fork. `docs/source/` in the repository is
upstream's documentation, and parts of it do not apply. The
[NOTICE](https://github.com/paoloviviani/Cerea/blob/main/NOTICE) records the attribution, and Cerea
is licensed under the [Apache License 2.0](https://github.com/paoloviviani/Cerea/blob/main/LICENSE).
