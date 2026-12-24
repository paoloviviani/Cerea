# Tools, public links, usage and export in the public API

What the contract (`src/lib/api/v3/tools.ts`, `account.ts`) cannot say.

## Tools

- `server/tools/extraction.ts` and `transcription.ts` are the run of each tool, for
  `/api/v3/tools/*` and the old `/api/v2/tools/*`. The routes differ in where the file comes from
  (an upload id, or a multipart part) and in how a refusal is worded.
- A history entry made from an upload takes the upload's id. That is what makes a repeated call find
  the entry instead of calling the model again. A call holds its upload under a claim of its own, so
  a second call at the same time is refused.
- The upload purpose `recording` exists because a message takes no video and transcription does.
  Its bytes are judged by `classifyMedia`, as the run judges them, and no message can take it.
- A reason that quotes the gateway or provider is marked `gatewayText` where it is made. The old
  routes show it; `/api/v3` answers its own sentence.

## Public links

`server/sharing/shares.ts` is unchanged in what it allows. One artifact has one live link, so a
repeated create answers `conflict`: an app that lost the answer finds the link in the list and, if
it needs the address, asks for a new one with `rotate`.

## Export

`GET /api/v3/export` keeps the old route's rule that only an administrator may export. An app is
never an administrator (ADR 0169), so only the web's cookie session can use it.
