# Knowledge bases, memory and skills in the public API

Entries: `lib/api/v3/knowledge.ts` and `memorySkills.ts`. The contract says what each route takes;
this is what it cannot say.

## Knowledge bases

- **The same service** as the web's old forwarder (`server/knowledge/service.ts`): the same rights,
  refusals and billing. Every call needs the user's gateway token, because whether a base shared with
  a group is reachable is asked of the gateway. A sign-in without one is answered `unavailable`.
- **Adding a file:** upload it (`/uploads`, `purpose` `knowledge`), then name the upload id. That
  purpose checks the bytes as a base does, in a base's words, and allows `maxDocumentBytes`; an
  upload for a message is taken too, but refuses some text a base reads. The same upload or the same bytes again answer the same document.
- **No search model:** `/knowledge-bases/status` tells (`ready`, `detail`); `me.features` has no
  field for it, as the answer depends on the models the user may use. Adding, retrying and
  reindexing answer `unavailable`.
- **A document's `error`**, to an app, is one of Cerea's own sentences (`indexErrorForApi`), or one
  general sentence in place of anything else. The web interface's session gets it as the screen
  always showed it (`indexErrorForUser`), which may be a reader's or a provider's words.
- **Preparing goes on after the answer:** read the list again until every `status` is `ready` or
  `failed`. A reindex is the same.
- **What a share dialog offers:** groups are `GET /billing-accounts` (`id` is the group's name, which
  is what `principal` takes), models `GET /models`, document readers `GET /document-readers`
  (`documentReaderId`).

## Memory

- Whether chats use it is `memoryEnabled` in `/settings`. The list can be read and changed either way.
- `memory` turned off by the server answers `not_found`; deleting still works.

## Skills

- Deployment skills are read here and changed only in the web interface's administration: no `/api/v3`
  route changes one, also for an administrator. `forbidden` is the answer.
- A skill is read by its id, a deployment one by any user. Other users' names and texts are data.
- A skill's zip is sent as `multipart/form-data`, as an upload takes only what a message can carry.
- A skill that does not parse: an app is told that much, the web interface also the parser's reason.
