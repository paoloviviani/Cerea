# Compaction of long chats

ADR 0171. When a chat nears the model's context window, the oldest messages are replaced, for the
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
  the history it sent was flattened or the turn ended on a request without tools (a limit, a repair):
  that request is smaller than the next one.
- The boundary counts only when a user message follows it (`compactionBoundary`); otherwise an
  earlier summary is used, or the full history sent.

## When

The **threshold** is `min(percent x window, window - max output - 1000)`, never under `window / 4`
(`max output` is the model's `max_tokens`, 4096 when unset). A model that reports no window is never
compacted.

The **size** of the next request (`measure`) is, after the last boundary:

- measured, only when the latest answer is complete, began after the summary was made
  (`stats.at >= compaction.at`) and has `contextTokens`: that, plus an estimate of what follows it;
- otherwise estimated: the messages (artifact operations stubbed, the current artifacts block,
  attached text as it will be inlined, 1000 tokens an image, tool calls and results without nested
  calls, reasoning when the model is sent it back), the summary, the system prompt and 4000 for
  tools. An older figure, or that of a stopped or failed answer or a parked one being resumed, is only a lower
  bound: tool results may have come after it.

Estimates take 3 characters a token, and one token for each character from U+2E80 up (Chinese,
Japanese, Korean, emoji). Other scripts that take many tokens, such as Thai or Hindi, are
underestimated until the provider has counted an answer.

## The cut

The most recent messages are kept whole up to a quarter of the threshold. The cut falls right before
a user message and never after the last one. No summary is made when it would newly cover less than
a tenth of the threshold (this stops one on every turn), or when the branch ends on an answer (a
parked turn being resumed uses the summary it has).

## The summary

One call per part to the turn's own endpoint: same model, user token, billing and privacy rules,
tagged with the turn's conversation and message ids so its cost is counted in the turn. The input is
a transcript of tagged blocks (`<user_message>`, `<assistant_message>`, `<attached_file>`,
`<tool_call>`, `<tool_result>`). Those tags are disarmed inside the blocks, so a file or a tool
result cannot pass for the user's words; external results are also marked as untrusted. Text and
inlined files are cut to 20,000 characters each, tool arguments to 1,000, results to 3,000; there is
no reasoning. The previous summary goes in front, if there is one.

A transcript larger than `min(window - reply - 2000, 60% of window)`, less the room for the notes
carried along, is split between blocks and rolled, in at most 8 requests; beyond that its middle is
left out, with a mark. The reply allowance is `min(16384, window / 4)`, at most the model's
`max_tokens`, and the prompt asks for a quarter of it in words, at most 1,500. A summary cut off by
its token limit is asked for once more at half the length, then counts as failed. The whole of it is
bounded by the turn's signal and 10 minutes. A line listing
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

- Any failure (refusal, timeout, an empty or twice cut answer, a save that fails) logs a warning
  without chat content and the turn goes on as if compaction did not exist; it is tried again after
  three more answers (`failedRecently`). The user's Stop ends the turn as usual.
- The summary call's tokens are not in the answer's token figures; the gateway's settled cost
  includes it.
- Estimates are not the provider's tokenizer. A request can still be refused as too large, for
  instance when the kept tail alone does not fit.
- A summary loses detail. The stored chat keeps everything.
- A model whose endpoint uses the legacy `completions` API is never compacted: that prompt is not
  built by `prepareMessagesWithFiles`.
