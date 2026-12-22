# Compaction of long chats

ADR 0170. When a chat nears the model's context window, the oldest messages are replaced, for the
model only, by a summary the same model writes. The user keeps seeing the full chat. It is automatic
and has no off switch; the one setting is the percentage of the window at which it happens
(`CHAT_COMPACTION_PERCENT`, 30 to 90, default 80, `compactionPercent.ts`,
`/api/v2/admin/compaction`, Administration -> Assistant -> Long chats). Coding agents (`/code`) and
background tasks do not use it.

Code: `src/lib/server/textGeneration/compaction/` (`decide.ts` pure, `summarize.ts`, `index.ts`),
applied in `utils/prepareFiles.ts`, wired in `textGeneration/index.ts`.

## Data

- `Message.compaction { summary, at, files? }` sits on the **last message the summary covers** and
  stands for it and all its ancestors. It follows branches and goes with a deleted subtree. Written
  by `saveCompaction` ([message-writes.md](message-writes.md)), never by a turn's own save. A later
  summary sits further down the branch; the latest one counts.
- `TurnStats.contextTokens`: input plus output tokens of the last main-model call of a turn, as the
  provider reported them. Only the tool flow records it (`turnStats.trackContext()`), and not when
  the history it sent was flattened or the turn stopped at the context limit.
- The boundary counts only when a user message follows it (`compactionBoundary`); otherwise the
  full history is sent.

## When

The **threshold** is `min(percent x window, window - max output - 1000)`, never under `window / 4`
(`max output` is the model's `max_tokens`, 4096 when unset). A model that reports no window is never
compacted.

The **size** of the next request (`measure`) is, after the last boundary:

- measured: the `contextTokens` of the latest answer whose turn began after the summary was made
  (`stats.at >= compaction.at`), plus an estimate of the messages after it. A stopped answer, or
  a parked one being resumed, does not count: tool results may have come after its last count;
- otherwise estimated at 3 characters a token: the messages (artifact operations stubbed, the
  current artifacts block, attached text as it will be inlined, 1000 tokens an image, tool calls and
  results without nested calls, no reasoning), the summary, the system prompt and 4000 for tools.

## The cut

The most recent messages are kept whole up to a quarter of the threshold. The cut falls right before
a user message and never after the last one. No summary is made when it would newly cover less than
a tenth of the threshold (this stops one on every turn), or when the branch ends on an answer (a
parked turn being resumed uses the summary it has).

## The summary

One call per part to the turn's own endpoint: same model, user token, billing and privacy rules,
tagged with the turn's conversation and message ids so its cost is counted in the turn. The input is
a plain-text transcript (text and inlined files cut to 20,000 characters each, tool arguments to
1,000, results to 3,000; external results marked as untrusted; no reasoning), after the previous
summary if there is one. A transcript larger than `min(window - reply - 2000, 60% of window)` is
split at message boundaries and rolled. The reply allowance is `min(16384, window / 4)`, at most the
model's `max_tokens`. The whole of it is bounded by the turn's signal and 10 minutes. A line listing
the files attached in the covered messages is added by the app, not the model, and carried into
later summaries (`compaction.files`).

## Applying it

`prepareMessagesWithFiles` sends what follows the boundary (and an opening system message), with the
summary in a fixed marked block at the start of the first user message. The bytes do not change from
turn to turn, so the provider's prompt cache holds. Artifacts are still read from the whole history,
so their versions and the current-artifacts tail are unchanged. Before `preprocessMessages`, files
of covered messages are dropped so their bytes are not loaded, except pictures: they are not sent to
the model again, but tools can still use them under their numbers (`image_1`, ...).

When the measured size is under the threshold, the history is replayed whole (`historyFits`): the
older flattening of past turns, which budgets at 3 characters a token, would otherwise drop tool
calls before the summary is due. That flattening remains the fallback in every other case.

## What the user sees

`MessageUpdateType.Compaction` (`running`, `done` with the summary, `failed`) at the start of the
answer that triggered it; each replaces the last. `CompactionNote.svelte` shows the running line
only while the message is generating, and nothing for `failed`.

## Failure and limits

- Any failure (refusal, timeout, empty answer, a save that fails) logs a warning without chat
  content and the turn goes on as if compaction did not exist; it is tried again after three more answers (`failedRecently`). The
  user's Stop ends the turn as usual.
- The summary call's tokens are not in the answer's token figures; the gateway's settled cost
  includes it.
- Estimates are not the provider's tokenizer. A request can still be refused as too large, for
  instance when the kept tail alone does not fit.
- A summary loses detail. The stored chat keeps everything.
- A model whose endpoint uses the legacy `completions` API is never compacted: that prompt is not
  built by `prepareMessagesWithFiles`.
