# Writing the interface

How the words in Cerea's interface are written. Read this before you add or
change any text a user sees: labels, buttons, toasts, error messages, empty
states, tooltips, `aria-label`s, page titles, settings descriptions. It is also
the brief for anyone extracting strings for translation: translate the
plain-language wording, not the technical term it replaced.

The owner's rule: _it should not be technical as much as possible._

## Who reads it

Everyone from a power user to someone who has never used a chat assistant. Write
for the second one and the first one still understands. A power user who needs
the exact term will find it on an admin page, in the docs, or in a tooltip that
adds it in brackets.

## Tone

- Plain, friendly, short. One idea per sentence. Say it the way you would say it
  to a colleague.
- Address the reader as "you". When the text names the people who use Cerea,
  say "users", not "people" ("Users can see their own review log"). The owner's
  preference, 2026-10-28.
- Sentence case everywhere ("Add connector", not "Add Connector"). Titles of
  things users name themselves keep their own case.
- Say what happened and what to do next. "Could not save. Try again." beats
  "Request failed (500)."
- No blame ("You entered an invalid..."), no stack-speak, no status codes, no
  environment variable names on pages ordinary users see.
- Do not promise what the code does not do. If something is partial or has a
  catch, say so in the same breath, briefly.
- Prefer a verb on buttons ("Sign in", "Add", "Check"), the thing's name on
  headings.
- Admin pages may be more technical, but still clear: a variable name or a URL
  is fine there, a paragraph of jargon is not.

## Terms

| Technical term                                            | The interface says                                                         | Notes                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP server                                                | connector                                                                  | Keep "MCP" only where an expert needs it: admin pages and the URL hint in the add-connector form ("the address of an MCP server").                                                                                                                                      |
| Base server, `.env` server, "Provided by this deployment" | built-in connector                                                         | Group heading "Built-in connectors".                                                                                                                                                                                                                                    |
| "from .env" pill                                          | "Set up by the administrator"                                              | Shown to administrators only. The admin page itself may say "Set in the .env file".                                                                                                                                                                                     |
| deployment, instance, gateway, Pystino                    | "here", "this service", "your administrator"                               | Leave it out when the sentence still works. Never name the gateway product to ordinary users.                                                                                                                                                                           |
| OAuth, authenticate, authorize                            | sign in                                                                    | "Sign in to this connector." Say "OAuth" only on admin pages and the advanced authentication choice, with "sign in" beside it.                                                                                                                                          |
| token, API key, bearer, credential                        | "access key" / "password"                                                  | Only on pages that need one (add a connector with a key, push set-up), and explain where it comes from. "Tokens" as the model's length budget: say "length" or "words", never "tokens", outside the Code context meter.                                                 |
| health check                                              | Check                                                                      | The button and the result ("Working", "Not reachable").                                                                                                                                                                                                                 |
| elicitation                                               | question                                                                   | "The assistant has a question."                                                                                                                                                                                                                                         |
| tool call, tool                                           | "action" (what the assistant does), "tool" kept in the connector tool list | "Allow this action?" Tool names themselves are shown as they are.                                                                                                                                                                                                       |
| artifact                                                  | file, or document                                                          | The panel is "Files". A card says what it is: "Document", "Diagram", "Web page", "Code". Keep "artifact" nowhere in the UI.                                                                                                                                             |
| knowledge base                                            | knowledge base                                                             | Already plain. "Embedding model", "reindex", "OCR" stay on the admin page only; elsewhere "ready to search", "Update".                                                                                                                                                  |
| system prompt                                             | instructions                                                               | "Custom instructions". The expert term is fine in the model editor's help line.                                                                                                                                                                                         |
| context documents                                         | project files                                                              | Files added to a project, searched by its chats; a member can pin one to send it in full. Notes: "project notes". A knowledge base linked to a project: "linked knowledge base".                                                                                        |
| sandbox, Pyodide, WASM                                    | "in your browser"                                                          | "Runs safely in your browser."                                                                                                                                                                                                                                          |
| skill                                                     | skill                                                                      | Already plain enough; describe it as "a saved way of doing something".                                                                                                                                                                                                  |
| sub-agent, delegate                                       | helper                                                                     | "The assistant asked a helper to look into it." Admin pages keep "sub-agent".                                                                                                                                                                                           |
| conversation                                              | chat                                                                       | Always "chat" ("Chats", "Delete all chats"), never "conversation". An agent's run is a "session", not a conversation.                                                                                                                                                   |
| Resources (the library page)                              | Resources                                                                  | Connectors, skills, knowledge. Keep.                                                                                                                                                                                                                                    |
| machine, device (a user's own computer)                   | computer                                                                   | One word for the computer an agent runs on: "Pair a computer", "Your computers", "This computer is offline". Never "machine" or "device" for it. "Device" stays only for a phone or browser that gets notifications. Daemon, enroll and pair are kept in the Code area. |
| Code area: workspace (a folder on a computer)             | kept                                                                       | Same reason.                                                                                                                                                                                                                                                            |
| Code area: agent                                          | agent                                                                      | The product word ("Agents panel").                                                                                                                                                                                                                                      |
| Code area: session                                        | session                                                                    | Kept: it is what an agent's run is.                                                                                                                                                                                                                                     |
| Code area: worktree, HEAD, branch                         | kept                                                                       | Git words for users who use git. Add a plain half-sentence.                                                                                                                                                                                                             |
| Code area: posture, ceiling, policy                       | kept, except posture                                                       | A session's permission levels are **Plan · Ask · Auto · Allow** everywhere. Never "Posture", never "Plan/Build".                                                                                                                                                        |
| error "The request failed (500)"                          | "Something went wrong. Try again."                                         | Keep the status code only in the console.                                                                                                                                                                                                                               |

## Kept terms

The agent (Code) area, and the local connectors section that goes with it, are
for power users. They keep their technical vocabulary on purpose:

- **local connector**: the section and the page name. Not "connector on
  your computer".
- **pair** ("Pair a computer"), daemon, enroll, workspace (a folder on a
  computer), session, worktree, ceiling, policy, galopin, opencode, subagent.
  The user's own computer is a **computer**, never a "machine" or "device".

Plain-language work in that area is limited to clumsy phrasing and error
messages (what happened, what to do). Do not rename its terms.

## Errors

Pattern: what happened, then what to do. "Could not save the connector. Check
the address and try again." If you do not know what to do, say "Try again in a
moment." Do not show raw server text unless it is the only information there is,
and then put it after our sentence.

API error strings that tests or other code match on are not interface text:
change them only together with their matchers.

## Writing a documentation page

The pages in `docs/` that the site publishes follow the tone and terms above, and
these rules. Notes for whoever changes the code go in `docs/dev/`, which is not
published.

- **One reader, one job.** The note at the top says who the page is for. A user's
  page never explains how Cerea is built; an administrator's page says what to
  set, what it changes and what can go wrong.
- **Lead with what the reader came for.** What it is in a sentence or two, how to
  do it, then the limits. Reasons only where they change what the reader does.
- **Keep it short.** Aim for under 2,500 words. A longer page is usually two
  pages, or holds text for `docs/dev/`.
- **Say each thing once.** Explain it on one page and link to it from the others.
- **Describe the current release.** No "used to", no ADR, issue or pull request
  numbers, no name of a function, file or table. What changed between releases is
  in the changelog.
- **Short paragraphs, small tables.** One idea per paragraph. A table cell holds a
  few words, not a paragraph: use a list or a heading instead.
- **Quote the interface exactly.** A label in bold is the label on the screen; check
  it in `messages/en.json`.
- **A new feature is findable the day it ships**: in `features.md`, on the page of
  the area it belongs to, in the navigation when it has its own page, and with a
  screenshot when it has a screen (`docs/dev/ui-screenshots.md`).
- **Moving a section** to another page: add it to `docs/assets/moved-sections.js`,
  so old links still land on it.
