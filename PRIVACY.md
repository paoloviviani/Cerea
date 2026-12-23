## Privacy

> Last updated: Sep 23, 2026

This is **Cerea**, a self-hosted chat application. It is not HuggingChat, and
nothing here is operated by Hugging Face. What follows describes what the
_software_ does; the answers that depend on who runs it — retention periods,
who the administrators are, which models are configured — belong to whoever
deployed this instance. Ask them.

### Sign-in

Authentication is **OpenID Connect against this deployment's own identity
provider**. There is no third-party social login. Which provider that is, and
what it already knows about you, is the operator's answer.

If the deployment allows it, an unsigned session is also possible; its
conversations are keyed to a browser session rather than to an account, and
they are gone when that session is.

### What is stored, and where

Everything below stays inside the deployment. Nothing is sent to Hugging Face
or to any other third party unless the operator has explicitly configured one.

|                                                            | Where                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------- |
| conversations, messages, attachments                       | this deployment's MongoDB                               |
| knowledge-base documents, their extracted text and vectors | this deployment's PostgreSQL                            |
| standing personal facts, if you opted in to user memory    | this deployment's MongoDB                               |
| your spend, and a record of each request                   | the gateway's ledger — see below                        |
| paired coding-agent machines                               | this deployment's MongoDB, see below the table          |
| files an agent showed you, once you open them              | this deployment's file store, see "Coding agents" below |

For a paired computer, Cerea stores a name, a machine id and the sign-in identity
it uses. It also stores its last sign-in token, encrypted, until the computer is
removed and for at most 30 days after, and hashes of a removed computer's last
tokens.

You can delete any conversation at any time from the interface. Deleting a
conversation deletes its messages and attachments with it.

### Where prompts go

Prompts are sent to the **gateway** this deployment is configured against
(`OPENAI_BASE_URL`), and the gateway forwards them to whichever model provider
it has been configured with. That is the one hop that may leave the deployment,
and what is at the other end of it is the operator's configuration, not this
application's.

Two things the gateway does on the way:

- **Accounting.** Every request writes a row: who called, which model, token
  counts and cost. Those rows are what usage reports and quotas read. The row
  may also carry the assistant's reply text.
- **Redaction**, when the operator has enabled it. Detected personal data is
  replaced with a deterministic placeholder _before_ the prompt leaves the
  deployment, and restored in the answer you see — so the provider never
  receives it.

### What does not leave your browser

- **Code execution.** Model-written Python runs in your own browser in a
  WebAssembly sandbox with no network access while it runs. Nothing is
  uploaded, and the deployment spends no compute on it. One exception, on by
  default: when code installs a package that is not bundled, your browser
  fetches it from the public PyPI index (`pypi.org`, `files.pythonhosted.org`).
  You can turn that off in your settings, and the operator can turn it off for
  everyone.
- **Coding agents**, if this deployment offers the `/code` panel. The agent
  runs on your own machine, which connects to this server over TLS with its
  own sign-in; the chat relays your prompts and the agent's answers. Your code, your
  working tree and the agent's session live on your machine and are not stored
  here, with one exception: when an agent **shows you a file** and you open it,
  the chat keeps a copy of that file (and, for a web page, the files it loads) so
  it opens again with the computer offline. Secret files are never copied.
  Copies are deleted when you delete or archive the session in Cerea; about a
  week after a session disappears from a computer that is online; when the
  computer is removed or unpaired (a computer signed out because the account was
  disabled loses its copies at the next daily clean-up); and with your account.
  If you make a **share link** to one of these copies (when the administrator has
  sharing on), the copy is visible to everyone the link allows, as for a chat's
  artifact: signed-in users of this deployment, or anyone with the link. The
  link stops working when the copy is deleted; a copy replaced within the same
  agent turn is followed by the link. For a web page, Cerea also keeps the page
  put together with its files for as long as the link lives, and deletes it with
  the link.

### Reading a URL, and reading a document

- Pasting a URL makes **this deployment** fetch it — either directly or through
  a headless browser it runs itself, never through a third-party scraping
  service.
- Attaching a PDF or an Office document sends it to the gateway's extraction
  endpoint. The deployment's own extractor runs locally and the document goes
  nowhere; an operator who has configured an upstream OCR model instead has
  made a deliberate choice, and it is one worth asking about.

### Technical details

[![chat-ui](https://img.shields.io/github/stars/huggingface/chat-ui)](https://github.com/huggingface/chat-ui)

Cerea is a fork of [huggingface/chat-ui](https://github.com/huggingface/chat-ui),
merged with its history intact. The whole repository is Apache-2.0.

The technical write-ups behind the statements above are in this repository:
`docs/pyodide.md` (the code sandbox), `docs/agent-machines.md` (coding agents),
`docs/browser.md` (URL fetching).
