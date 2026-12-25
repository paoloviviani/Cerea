# Links the chat never saw

When a turn ends, `checkAnswerLinks` (`src/lib/server/linkCheck/`) stores `Message.unseenLinks`: the
web links of the answer that nothing accounts for. The page marks them. No model call and no request;
no setting. The mark means only that the address did not appear in anything the chat read or was
given. Never describe a link without it as verified or as supporting a claim.

The rule throughout: mark only when sure; when it cannot tell, do not mark. An extra acceptance is
fine, a false alarm is not.

`[]` means checked, nothing to mark. Absent means not checked: an older answer, a run where the model
was not asked (a parked call resumed without a model round), an error, the 2 s time limit, or one of
the "cannot tell" cases below. A new check from scratch replaces the list each time a turn of the
answer ends (`runTurn.ts`, `parkedSweeper.ts`), and removes it when it cannot run. It runs before the
turn asks whether it was overtaken, so that the save follows that question closely.

## Links of the answer

`answerLinks.ts` reads them with one linear pass, not with `marked`, which takes superlinear time on
hostile text: Markdown targets, `<…>`, reference definitions, bare GFM autolinks and `【…】` chips;
not code, images, think blocks or artifacts. `answerLinks.spec.ts` compares it with the page's
renderer. Where the two differ, a mark must at worst be lost. In a stopped or cut answer, a link that
may be half written at its end is left out. `chipUrl` (`utils/linkKey.ts`) reads a chip's address for
both the page and the server.

Text glued to a bare link (`»`, `…`, `。` and what follows) is drawn as part of it. Such a link also
counts when the address up to its first non-ASCII character does, unless that character is a Latin,
Greek or Cyrillic letter, or the cut would end a path or a parameter with no value.

`linkKey` (same file) is the form both compare: `https://` whatever the scheme, no `www.`, default
port, fragment, trailing slash or tracking parameters; other parameters kept, with `+` as `%20` and
`%2F %5B %5D %3B %24` as their characters (not `%26 %3D %2B %23`); `dx.doi.org` is `doi.org` with the
DOI in any case; an arXiv `abs`, `pdf` or `html` address, with or without version, is one paper;
`youtu.be/ID` and YouTube's `watch`, `embed` and `shorts` addresses are one video
(`https://youtube.com/watch?v=ID`, other parameters dropped). Not judged: anything but `http(s)`,
hosts without a dot, private addresses, reserved names, the pages of this Cerea (`PUBLIC_ORIGIN`),
links too long to search for (2,000 characters), and links after the first 200.

## How a source is searched (`search.ts`)

Addresses are not read out of sources: each link is searched for in each source as plain text, and the
characters around a hit are checked. Source and link are first put in one form: backslashes removed
(`\uXXXX` and `\n` escapes read first), HTML entities (also escaped twice) and percent-encoding
decoded, tracking and empty parameters removed, `.` and `..` segments resolved, zero-width characters
and colour codes removed, lower case, NFC, `+` as a space.

- The needle is host, path and query, without scheme. Before a hit: nothing that could extend the
  host name (`www.` is fine, another subdomain is not).
- After a hit, the address must not clearly go on: not a letter, digit, `-`, `=` or `%`; not `_` or
  `~` followed by one; not `_(` or `,_`; not `/` followed by a letter, digit or `@`, nor `.` by a
  letter or digit; not `?` (or `&`, when the link has a query) followed by a parameter that is not a
  tracking one (`&nbsp;` is not a parameter). Anything else ends it, also `.git` and any non-ASCII
  character.
- A paper is searched by its arXiv id (with any version and query), a video by its id, a bare site
  address by its host, any page of which will do. A DOI is searched by itself; a publisher's `vN`,
  `.pdf`, `.full`, `/full`, `/pdf`, `/abstract`, `/html`, `/epdf`, `/meta` after it and `doi` glued
  before it are allowed.
- Relative addresses: a tool result counts when it (or the call's arguments) names the host and the
  result holds the path after a quote, `(`, `=`, `:`, blank or `<`. A relative address without a
  leading `/` (after `href=`, `src=`, `url:` or `](`, `./` and `../` dropped) counts when it is the end
  of the link's path from some directory on.
- In attached files, retrieved passages, instructions and document tool results, an address wrapped
  across lines is also found.
- Large texts are searched in slices of 1 MB, and the search pauses so that other requests run.

## What accounts for a link

- The user's messages on the branch. Not `wake` messages, which the server writes from what models
  wrote.
- `readableAddresses`: what searches returned and pages read, of helpers too.
- Tool results on the branch and the answer. For a built-in tool, an address the call's own arguments
  named does not count (a code run printing an invented address has not found it). Connector results
  count whole, and so does the answer to `ask_user_question`, which is the user's own.
- The error of a failed call, a connector's too, for addresses the call did not ask for ("403, see …
  to request access"). The same for a helper's failed calls.
- An address that was opened, even if the result does not repeat it: an argument of a connector call
  that is nothing but an address, and the `url` of a `web_fetch` or `web_fetch_structured` whose result
  is a page (`Title:`, `URL:`).
- `agent_*` and the old `browse`: results count whole, as Cerea cannot see what they opened.
- `delegate`, `research` and the background task tools answer in a model's words: what the helper's own
  tools returned counts instead (`subAgentTranscripts`, `backgroundTasks.thread`). Where that record
  is missing, cut or compacted, the helper's words count.
- Links of earlier answers on the branch, except marked ones.
- The prompt: instructions, project notes and files, memory, skills, retrieved passages, notes about
  edited files, the system prompt of the tool loop and the tool definitions offered
  (`TextGenerationContext.givenTexts`), and the text of attached files.

## When it cannot tell

Nothing is marked in an answer with a link left over when the model could have read it in a picture:
a picture attached to a user message on the branch, the page images of a scanned PDF, a successful
`view_image` or `look_doc` (a helper's too), or a tool result that holds an image. (A connector's
pictures are stored as conversation files and reach the model only through `view_image` or
`look_doc`.) The same when an answer is too large to read (500,000 characters, or 200 artifact tags).

## Known limits

- A link the assistant wrote into a document or a file and read back later counts as seen.
- An address a model put in a memory or a project note counts as seen.
- A connector that repeats what it was given, or answers for a page that does not exist after being
  asked to open it, makes the address count.
- An invented address assembled from pieces by code, and printed, counts as seen.
- An address built in pieces by code, and fetched by it, is known only if the result shows it.
- A link typed by the user into a file in the editor, and nowhere else, can be marked.
- Some addresses that only begin like the link account for it: the link followed by other
  punctuation and more, such as `;`, `!`, `(`, `,` (not `,_`) or a non-ASCII letter
  (`/wiki/Z` is accounted for by `/wiki/Zürich`).
- The same parameters in another order are another address, so such a link can be marked.
- `/api/v3` may list a link that is in an HTML comment or in indented code of an answer, though the
  page draws no link there.
- Pictures in the previews of a document the assistant wrote, and generated images, are not treated as
  a place an address could be read from.
