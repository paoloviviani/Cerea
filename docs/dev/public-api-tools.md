# Tools, public links and usage in the public API

What the contract (`src/lib/api/v3/tools.ts`, `account.ts`) cannot say.

## Tools

- `server/tools/extraction.ts` and `transcription.ts` are the run of each tool, for
  `/api/v3/tools/*` and the old `/api/v2/tools/*`. The routes differ in where the file comes from
  (an upload id, or a multipart part) and in how a refusal is worded.
- A history entry made from an upload takes the upload's id. That is what makes a repeated call find
  the entry instead of calling the model again. A call holds its upload under a claim of its own, and
  on an existing entry the result it makes (`claimToolResult`), so that a second call for the same
  one at the same time is refused. The old routes take no claim.
- A user has at most three runs at once, counted per server process: each holds its file in memory.
  The web session's abort ends the call to the model, and the place and the claim are held until the
  work has ended. An app's run goes on when its connection is lost, and its result is kept.
- The upload purpose `recording` exists because a message takes no video and transcription does.
  Its bytes are judged by `classifyMedia`, as the run judges them, and no message can take it.
- A reason that quotes the gateway or provider is marked `gatewayText` where it is made. The old
  routes show it, and `/api/v3` does to the web interface's cookie session; to an app sign-in it
  answers its own sentence.

## Public links

`server/sharing/shares.ts` is unchanged in what it allows. One artifact has one live link, so a
repeated create answers `conflict`: an app that lost the answer finds the link in the list and, if
it needs the address, asks for a new one with `rotate`.

A share names what it shows by what the lists give: a document by `identifier`, a produced file by
`fileId` and `versionId` (the version must have a stored row, so an attached file is `not_found`), an
agent's file by `artifactId` and `versionId`. The link of an agent's file keeps that `versionId`
(`agent.versionId`), because the digest of the main file does not tell apart versions that differ in
the files kept beside it. A link without it (made by digest) shows the first version with that
digest. A version that is replaced or deleted moves or ends the links that name it.

The web's share dialog holds a produced file's name and digest: it finds the `fileId` and
`versionId` in `GET /conversations/{id}/files`, where that version's `contentKey` is the digest.
