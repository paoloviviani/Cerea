# The sidebar, and signing out at both ends

**One sidebar, one list.** From the top: the logo and product name, **New chat**, the rows **All
chats**, **Tools** and **Resources**, the branches **Projects** and **Computers**, then one list of
chats and agent sessions by date, then the user's foot. There is no switch between chats and agents. `components/nav/` holds the pieces:
`NewMenu`, `ProjectsBranch`, `ComputersBranch`, `SidebarList`, `SessionMark`, `TreeBranch`,
`TreeLeaf`, `RowMenu` and `NavFooter`.

The rows on top are single addresses: **All chats** (`/chats`), **Tools**, and **Resources** (the
tabbed page hosting models, Custom models, memory, knowledge bases and skills). **Settings** and
**Admin** for administrators (gated on `gatewayIsAdmin`, the gateway's answer, not the chat's own
flag) are in the user menu; signed out, Settings is a row at the foot. Only what has contents worth
expanding is a branch: a disclosure triangle revealing a list you then clicked to open a dialog
anyway was worse. The row or branch of the open page is highlighted and has `aria-current="page"`
(Computers on `/code` with no `agent`).

**Text size.** On the desktop (from `md` up with a pointer that hovers) the sidebar and the menus
are 14px with 12px small text, and rows are 32px; phones, the drawer and touch tablets keep the
larger sizes. `styles/main.css` has the one override: it sets the `--text-*` tokens on
`nav.app-sidebar` and `.app-menu` (every menu carries that class, since menus are drawn on
`<body>`; the context meter's popup is a panel, not a menu, and keeps the page's sizes), and defines the `desk:` variant the rows use (`desk:h-8`).

**New chat** is a link, one click to the start page. Where coding agents are on, an arrow at its end
opens a menu with **New chat** and **New session** (`NewAgentSession`); without agents there is no
arrow. A dialog sits on `<body>`, where Svelte may delegate its events (any mounted bits-ui portal
puts them there), so `Modal` lets a click on a link travel on: stopped, the link would be a full
page load instead of a client-side navigation. A dialog with a link to another page closes itself
when the link is followed (`PermissionsDialog`), since the sidebar it was opened from stays.

**Projects is a page as well as a folder.** The **label is a link** (to `/projects`) and **only the
chevron expands or collapses** the branch. The chevron is at the row's right end, and the icon and
label line up with the rows above. They are two controls and two tab stops, never one button: the
chevron is its own button named "Expand Projects" / "Collapse Projects" with `aria-expanded`.
`TreeBranch` does this when given an `href`; the folders inside a branch keep the single button.
**Computers** follows the same rule, its label linking to `/code`. Do not make the label toggle
"because every tree does": the chevron is the toggle, and the label is where you go.

**Computers** (`ComputersBranch.svelte`) holds `CodeNavTree` with everything it has. It is closed at
first and the choice is remembered in the browser (`utils/computersOpen.ts`); the two mounted
sidebars (desktop and drawer) share it. Navigation never opens it. Closed, it says how many computers
are online, or "Sign in again" when the sign-in has gone stale. Without agents it is not drawn.
Its label's page is the **Computers page** (`code/AgentsStart.svelte`): the sessions that wait, then
a block per computer. It takes the computers used only for connectors from the same read of
`/api/v3/computers` (`codeDeviceList.connectorsOnly`). A computer's `⋯` menu there and in the tree
is one: `code/DeviceMenuItems.svelte`, with `code/DeviceDialogs.svelte` for what it opens.
A cloud create in progress on the first-run screen opens it once, without remembering that.

**The width is one variable.** The desktop sidebar is `--nav-width` (340px, in
`styles/main.css`): the layout's grid column, the collapse handle riding its
edge and the width pinned on the nav's children all read it, so they cannot
disagree. It was 260, then 300 because titles and the /code tree's nested rows
(flush machines and workspaces, indented sessions and subagents) were
unreadable once the
text grew by a pixel; 340 because at 300 a session row's state dot, badges and
⋯ menu still cut its title short, while the phone drawer (85% of a 390px
screen, ~330px) showed it whole. It means nothing below `md`, where the sidebar is the
drawer. Put no pixel width for the nav anywhere else.

Four rules:

- **a tree's contents load when it is opened**, never on page load. A project's
  chats load when _its_ folder opens, not with the project list — a dozen
  projects would otherwise be a dozen requests to draw a sidebar nobody
  expanded;
- **managing a project happens on its own row**, through the `⋯`: **Project
  settings** navigates to the project's page (`/projects/<id>`), Delete removes
  it after a confirmation that says what is _kept_ (the chats return to the
  ordinary list; the knowledge bases are gateway resources with their own
  owner). The Projects header has no `+`: a new project is made on `/projects`,
  which always offers it. There is no overlay and
  no nested Edit: the page tells the tree to reload through `projectsRevision`;
- **the list of all projects is a page, and the label opens it.** `/projects`
  (`ProjectsManager`, just that list, each card a link to the project's page)
  was once reachable only from a project page's back link, and the rule here
  said nothing in the sidebar opens it. That rule is reversed on purpose: the
  Projects label is the way to it, and still no overlay;
- **a project's chats are under the project and in the date list too**, there
  with the project's name as a badge (`projectId` on `ConvSidebar`). The list is
  "what you worked on lately", and a chat must not vanish from it for being
  filed. `/chats` marks them the same way. Being listed twice, a rename or a delete on any surface
  says so through `stores/chatSync.ts`, which keeps both lists in step. Only a drag that did not
  start in the date list takes a chat out of its project when dropped on it (`chatDrag.fromList`).

**The date list** (`SidebarList.svelte`, `utils/sidebarList.ts`) holds chats, project chats
included, and the agent sessions no chat started, newest first, under the date headings of
`groupConversations`. A session row has the code icon and the computer's name; it links to
`/code?device=&ws=&agent=`. Sessions are listed for `SESSION_LIST_WINDOW_MS` (30 days) after their
last activity, and while more chat pages exist, sessions older than the oldest loaded chat are held
back, so order never needs correcting (one that needs the user is listed all the same). The
list is the drop target that takes a chat out of its project.

A session row has the same ⋯ menu as under Computers. The items are `code/SessionMenuItems.svelte`
and what they open is `code/SessionDialogs.svelte` (Permissions, Rename, the Archive and Delete
confirmations and their after-effects); `CodeNavTree` and `SidebarList` each mount one of the
latter, outside their rows, so a dialog stays when its row moves or goes. In the list the button
sits beside the link and uses the chat rows' trigger (`nav/rowTrigger.ts`), not the tree's
`.nav-reveal` rules, which exist only while the tree is mounted. A touch long press opens it too.

A chat that started sessions has **no rows for them**: its own row carries a mark, "Needs you" or
"Working" (`utils/sessionMark.ts`, the one rule used by chat rows, session rows and the tree). Needs
you means the session or a subagent under it waits for an answer; a computer that is offline gives no
mark. A session spawned by a chat's session (`session_spawn`) belongs to that chat too: the sidebar
follows `parentId`, else `spawnedBy` on the same computer (`spawnChain`), up to the nearest linked
session, and the line above the message box offers its ask. Opening a chat from a "Needs you" row opens the waiting session,
once (`stores/revealAsk.svelte.ts`); a user who scrolls or presses anything first is left alone, as
is one whose side panel shows that session already.

- **Only the chat that started a session** carries its mark (`startedIn`). A session a chat only
  sent a message to keeps its own row and gives that chat no mark; the chat is still picked up when
  it ends.
- **Which chat started a session** comes from `GET /api/v3/agents/conversations`, read to the last
  page: the caller's own links only, without deleted or archived chats. The link is written whenever coding agents are on;
  stopping a session keeps it (flagged `stopped`, which only stops the wake), deleting the session
  removes it. `stores/codeSessionChats.svelte.ts` keeps them in memory and reads again for a session
  it has not asked about, on window focus, when a chat's answer ends, and when a chat is archived,
  unarchived or deleted. It holds a session back from the list until it has asked; one first seen
  while a chat is generating may be asked about before its link is written, so it is held, and asked
  again every few seconds, for `SESSION_HOLD_MS` (30 s) before it counts as standalone.
- **The sessions themselves** are the machines' answers (`codeTreeCache`), read on every page while
  agents are on by one shared owner (`stores/codeComputers.svelte.ts`, `useComputers`). There is no
  server-side session store: the machine owns its sessions, and `CodeAgent.ts` forbids a second one.
  Nothing is read while the tab is hidden or the sign-in is stale.

**`/chats` and its search** (`components/chats/ChatsList.svelte`). A search box
focused on open, rows of title, last updated (relative), model and the project
badge, newest first, more rows as the end scrolls into view. The filter is the
**server's**, as an optional `q` on `GET /api/v3/conversations` rather than a
new endpoint, because it is that same list with one more condition: the same
auth condition (the caller's own conversations, so their own project chats are
in and a colleague's chats in a shared project are not — those stay on the
project's page), the same sort, the same cursor paging, the same row shape, and
no second route to keep in step. Three things about `q`:

- **case and accents are folded in the pattern**
  (`server/titleSearch.ts`), because MongoDB's `$regex` ignores collation: each
  letter becomes a class of its cased and accented forms plus any combining
  marks (so a title stored decomposed matches), and everything else is escaped,
  so `c++` and `(draft` are text. Latin only; a Greek or Cyrillic accent is
  matched as typed. Whitespace runs match any whitespace;
- **the length is capped** at `MAX_TITLE_QUERY_LENGTH` (100, in
  `constants/pagination.ts`; the box has the same `maxlength`) and the rest is
  ignored rather than refused;
- **the index is `{ userId, updatedAt, title }`**, which _replaces_ `{ userId,
updatedAt }` (`database.ts`). An unanchored folded regex cannot use an index
  for bounds, but with `title` as a trailing key Mongo tests it on the index
  entries and fetches only the matches: on 3,000 of one user's conversations
  with 24 KB of messages each, 2,959 documents fetched became 31 (and 0 for a
  search with no match). The old index has to be dropped, not kept beside it:
  with both, the planner keeps picking the narrower one and the search never
  gets the benefit. The list without `q` costs the same on either.

**Title only.** Searching message text is a different cost, not a bigger
version of this one. A regex over `messages.content` reads every message of
every conversation the person owns; a text index would hold every message of
every user and be rewritten on each turn, and it matches words and stems, not
the substrings a title search does. The sound way is the embedding/retrieval
pipeline the projects already have for "index past chats", which is per-project
and opt-in. It was left out on purpose.

**Signing out ends the session at both ends** (`routes/logout/+server.ts`), and
the second end is the one that was missing. `POST /logout` deleted the local
session and cleared the cookie correctly, then redirected to `/` — which re-ran
the OIDC flow, and the _provider's_ still-live session signed the person
straight back in with no prompt. From the outside, Sign out did nothing. It now
does RP-initiated logout: local session first (so a provider round trip that
never returns still leaves this app signed out), then the browser to the
`end_session_endpoint` with `id_token_hint` and back.

Three things that follow, all found by running it:

- **the id token is kept on the session** (`Session.oauth.idToken`) for exactly
  one purpose, `id_token_hint`. It was previously discarded;
- **Keycloak answers 400 for an unregistered `post_logout_redirect_uri`**, and
  `post.logout.redirect.uris = +` registers only the _login_ callback — not the
  app root the browser is sent back to. Register a wildcard under the
  published origin instead, which is safe only because the deployment serves
  one origin;
- **landing on a login prompt afterwards is the proof, not a fault.** The
  browser returns to `/chat/`, which is unauthenticated by then and bounces to
  the provider's login page.

A provider advertising no `end_session_endpoint` keeps the old behaviour
exactly: the local sign-out still happens, and `getOIDCLogoutUrl` returns
`null` rather than throwing.

One trap for anyone writing a check against the panel: matching a row by
`>Label<` fails for exactly the rows that carry a count badge, because the
label is then followed by whitespace and a `<span>`. Strip the tags and match
the text.
