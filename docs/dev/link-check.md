# Links the chat never saw

When a turn ends, `checkAnswerLinks` (`src/lib/server/linkCheck/`) stores `Message.unseenLinks`: the
web links of the answer that nothing accounts for. The page marks them. No model call and no request;
no setting. The mark means only that the address did not appear in anything the chat was given or
found. Never describe a link without it as verified or as supporting a claim.

`[]` means checked, nothing to mark. Absent means not checked: an older answer, a run where the model
was not asked (a parked call resumed without a model round), an error or the 2 s time limit. A new
check from scratch replaces the list each time a turn of the answer ends (`runTurn.ts`,
`parkedSweeper.ts`), and removes it when it cannot run.

## What is compared

`linkKey` (`src/lib/utils/linkKey.ts`), used by the server and the page: `https://` whatever the
scheme, no `www.`, default port, fragment, trailing slash or tracking parameters; other parameters
kept; `dx.doi.org` is `doi.org` with the DOI in any case; an arXiv `abs`, `pdf` or `html` address, with
or without version, is one paper. Not judged: anything but `http(s)`, hosts without a dot, private
addresses, reserved names, and the pages of this Cerea (`PUBLIC_ORIGIN`).

The links of an answer are those the page draws: Markdown links, autolinks and `【…】` chips, not those
in code, images, think blocks or artifacts.

## What accounts for a link

- The user's messages on the branch, with or without `https://`. Not `wake` messages, which the server
  writes from what models wrote.
- `readableAddresses`: what searches returned and pages read, of helpers too.
- Successful tool results on the branch and the answer. For a built-in tool, an address the call's own
  arguments named does not count (a code run printing an invented address has not found it). Connector
  results count whole.
- An address that was opened, even if the result does not repeat it: an argument of a connector call
  that is nothing but an address, and the `url` of a `web_fetch` or `web_fetch_structured` whose result
  is a page (`Title:`, `URL:`).
- `agent_*` and the old `browse`: always, Cerea cannot see what they opened.
- `delegate`, `research` and the background task tools answer in a model's words: what the helper's own
  tools returned counts instead (`subAgentTranscripts`, `backgroundTasks.thread`). Where that record
  is missing, cut or compacted, the helper's words count.
- Links of earlier answers on the branch, except marked ones.
- The prompt: instructions, project notes and files, memory, skills, retrieved passages, notes about
  edited files (`TextGenerationContext.givenTexts`), and the text of attached files.
- A DOI or arXiv id written as text stands for its address. Any page of a site stands for the bare
  address of the site.

## Known limits

- A link the assistant wrote into a document or a file and read back later counts as seen.
- An address a model put in a memory or a project note counts as seen.
- A connector that repeats what it was given, or answers for a page that does not exist after being
  asked to open it, makes the address count.
- A link typed by the user into a file in the editor, and nowhere else, can be marked.
- An address built in pieces by code, and fetched by it, is known only if the result shows it.
