# Projects in the public API

`/api/v3/projects` ([public-api.md](public-api.md)) is what the web interface calls (the memory
card under a reply still removes through `/api/v2`). It shares its logic with `/api/v2/projects`:
`server/projectManage.ts`, `projects.ts`, `projectFiles.ts`, `projectNotes.ts`,
`knowledge/pastChats.ts` and `conversationProject.ts`.

- **Who may do what** is `permissions` on the project, and `canManage` on each file and note. A
  project the user cannot see is `not_found`, never `forbidden`.
- **A file** is added from an upload (`/uploads`). An upload serves one add; a
  refused add gives it back. The same bytes twice is `conflict`, so after a lost answer read the list.
- **Members** are `{kind, principal}`, as a knowledge base's shares: `principal` is an email address
  (stored lower-cased) or a group's name.
- **Why indexing failed** is given to apps in Cerea's own words only. The web interface (the cookie
  session) is given the stored text, which may be a provider's.
- **The list of a project's chats** carries `othersCount`, as the project does.
- **A chat** is put into a project with `PATCH /conversations/{id}` (`projectId`).
- **Notes turned off** (`me.features.memory`) refuse reading, adding and changing as `not_found`;
  deleting still works.
- **Elsewhere:** the names of linked knowledge bases are the knowledge endpoints'; the groups a user
  can share with are `GET /billing-accounts`.
