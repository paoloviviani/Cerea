# The `/code` panel: operating it

!!! info "For operators"

    Deploying and running the Agents panel; users using it want [Agent computers](agent-machines.md) and its
    [reference](agent-machines-reference.md).

The Agents panel drives **coding agents running on users' own computers**
from the chat's sidebar. The agent (opencode, or any ACP agent) runs on the
user's computer under **galopin**, a single binary built from this
repository's `agent/`. galopin dials **out** to the deployment over WSS and
authenticates with its own OIDC credential. The deployment runs no model and
stores no code for it.

This page is for operators. The user using the panel wants
[Agent computers](agent-machines.md) (getting started) and the
[reference](agent-machines-reference.md) instead.

A session waiting on a busy model says so: when the provider answers "rate limit"
or "overloaded" and the agent retries with backoff, the view shows "Retrying —
<the provider's message> (attempt N, next try in S s)" beside Stop instead of a
silent running turn. This needs the galopin update; an older computer keeps the
plain running look.

## What gets deployed

Nothing extra. The computer link is one WebSocket endpoint
(`GET /api/v2/code/machine`), served by the chat process itself. There is no
relay, no extra container and no extra port. The chat also serves the galopin
binaries and their checksums at `<base>/galopin/`, with an installer at
`<base>/galopin/install.sh`.

## Turning it on

In the deploy kit: `./configure --agents` at install time, or
`./configure --set CODE_AGENTS_ENABLED=true` on an existing install, then
`docker compose up -d`.

| Variable                                              | What                                                                                                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CODE_AGENTS_ENABLED`                                 | `true` shows the Agents switch and serves `/code`; anything else hides it and `/code` answers 404                                                     |
| `CODE_TERMINAL_ENABLED`                               | `true` allows browser terminals on computers that also allow them (below); off by default                                                             |
| `CHAT_SCHEDULES_ENABLED`                              | on with the panel; exactly `false` is the kill switch for scheduled actions (below)                                                                   |
| `CHAT_SCHEDULES_MAX_PER_USER`                         | how many schedules one user may have; default `20`                                                                                                    |
| `CHAT_VAPID_PUBLIC_KEY` / `_PRIVATE_KEY` / `_SUBJECT` | optional: Web Push keys, so users are notified when an agent needs them ([Notifications for agents](#notifications-for-agents)); the kit creates them |
| `CODE_MACHINE_ISSUER`                                 | the issuer a computer's token must come from; defaults to the chat's own (`OPENID_PROVIDER_URL`)                                                      |
| `CODE_MACHINE_AUDIENCE`                               | the audience a computer's token must carry; default `pystino-api`                                                                                     |
| `CODE_MACHINE_CLIENT_ID`                              | the client a computer's token must be issued to; default `opencode-enrollment`                                                                        |

The last three only need setting when computer tokens come from somewhere
unusual; the deploy kit's defaults match its bundled Authelia.

## Who may use /code

`CODE_AGENTS_ENABLED=true` is the outer switch and always wins: off hides the
Agents switch and `/code` answers 404 for everyone. When it is on, a further
per-user answer applies on a Pystino gateway deployment: the gateway's
`code_agents` capability (set per deployment and granted per group in the
gateway console — [Chat-only
users](https://github.com/paoloviviani/Pystino/blob/main/docs/identity.md#chat-only-people)).
A user without it never sees the Agents switch, `/code` answers 404 for
them with "not available for your account", and every pairing, device,
schedule, file and terminal endpoint refuses them the same way — the panel
reads as hidden, not as a refusal to argue with. Their computer link is closed
(`4404`, the device staying enrolled) and reconnects by itself once a group
grants the capability. A deployment with no gateway (the generic preset) is
decided by the env switch alone, as before; so is an older gateway that sends
no `capabilities` field — absent reads as allowed, never as a refusal.

## Setting up a computer

On the computer, with `<origin>` the deployment's origin:

```sh
curl -fsSL <origin>/chat/galopin/install.sh | sh
galopin enroll --issuer <origin>/authelia --gateway <origin> --cerea <origin>/chat \
  [--no-terminal] [--deny CLASS] [--workspace-root PATH] …
galopin run
```

The pairing dialog prints this as one command, one step per line, calling the
installed binary as `~/.local/bin/galopin`. With its **Install opencode** box
ticked it adds opencode's own installer, pinned to the release galopin is tested
against (`agent/packaging/opencode-version`), before `enroll`.

The installer checks the binary against the deployment's `SHA256SUMS` and
refuses a mismatch. The computer then appears in the panel as **pending**
until its owner confirms it.

`galopin run` in a terminal stops when the terminal closes. To keep it running,
the computer's owner installs it as a systemd user unit on Linux or a
LaunchAgent on macOS ([Keeping it running](agent-machines-reference.md#keeping-it-running));
to update galopin, the computer's owner re-runs the install line and restarts it
(`systemctl --user restart galopin`); no re-enrollment is needed, and the
computer keeps its pairing and policy ([Updating galopin](agent-machines-reference.md#updating-galopin)).

## Two vetoes: the computer's and the deployment's

The computer's owner decides at enroll time what the computer allows (files,
terminals, a local deny of a kind of action, slash-command shell, models from
elsewhere, workspace roots). The panel's **Pair a computer** dialog offers every one of
those flags, so nobody edits the printed command by hand. Those settings are stored on the computer, and the chat can never
loosen them over the link. The table of every flag, its default and what it
decides lives in one place, [The computer policy](agent-machines-reference.md#the-computer-policy);
the owner can tighten a computer later without re-enrolling, but loosening
needs a new enrollment.

**The terminal needs both sides to say yes.** The computer allows it unless it
was enrolled with `--no-terminal` (a computer enrolled before terminals were on
by default needs enrolling again), and the deployment must set
`CODE_TERMINAL_ENABLED=true`.
Everything in /code needs a sign-in within the last 7 days; the computer's own
link is unaffected (see below). A terminal also re-checks that every minute.
An open terminal is an ordinary shell running as the computer's owner:
**anyone who controls that user's Cerea session can run commands on the
computer**, with no model and no permission rule in between. Enable it only
where that is acceptable: **enabling it lets a Cerea session change the
computer's local policy** (a shell can edit `policy.json` and the config
galopin starts the agent with). Both sides record terminal opens and closes,
never their content.

**On a phone,** a tap in the terminal opens the keyboard, a swipe scrolls, and a long press (about half a second) selects the word under your finger, with a handle at each end and a **Copy** / **Select all** bar next to it, like a native terminal app. Drag a handle to extend the selection, also across lines (near the top or bottom edge it scrolls the history for you). This works while a program such as vim or opencode uses the mouse. Tapping elsewhere, typing or a swipe ends the selection. **Select text** in the key bar still opens the whole buffer as plain text.

**What the fixed floor and the local deny are, until the OS sandbox exists.**
They are galopin refusing or asking about the calls the agent shows it, which is
as advisory against `bash` as any tool-level rule: a shell can do anything the
ask for it does not name. A local `--deny command` is meaningful against a
hijacked Cerea session; `--deny web` while commands may run is not (a command can
fetch), and `galopin enroll` / `galopin policy set` warn about that combination. A session
created by an older galopin may still show the **stuck Deny** banner (its
stored rules are append-only); start a new session to clear it.

## The 7-day sign-in

Everything in /code needs a sign-in within the last 7 days
(`src/lib/server/code/stepUp.ts`); the computer's own link is unaffected. It is
one deny-by-default guard in `hooks/handle.ts`: every request under
`/api/v2/code/` except `GET /api/v2/code/status` answers
`401 {code: "reauth_required"}` while the session's `authTime` is older than the
window, or missing (the hook reads it off the session document it already
loaded, with no extra query). A route added under that prefix later is
protected without anyone remembering to; the guard spec fails if one appears
that it has not been told about.

`/status` is the one open route. It returns only
`{enabled, signedIn, fresh, reauthPath, signInPath}` plus `freshUntil` when
fresh, and nothing derived from a computer: no names, counts or inbox badge.
`reauthPath` is a `/login?reauth=1&next=/code` path (with the app base) for the
**Sign in** button; `signInPath` is the same destination without the force, for
a caller with no session at all. A session can be unusable two ways, and the
panel says which: **stale** (signed in, older than 7 days) gets the forced
re-login, **signed out** (no session at all — the ordinary expiry of a chat
without a refresh token) gets the plain sign-in, which the identity provider's
own SSO session answers silently. A signed-out open tab leaves for that plain
sign-in by itself (guarded against a loop: a redirect that already happened in
the last minute is not repeated, and the card shows instead); with
Authelia's bundled session settings, ticking **Remember me** at sign-in is what
makes that re-login silent — without it the provider asks for the password
again after an hour regardless of Cerea.

Three things the hook cannot see, each handled where it lives: the computer link
and the terminal socket are WebSocket upgrades that bypass hooks (the terminal
re-checks freshness in its own 60-second loop and closes with `4403
reauth_required`), and an event stream opened while fresh ends itself with a
`reauth_required` frame at `authTime + 7d`. The page asks `/status` on load, and
a shared `codeReauth` store flips on any `reauth_required` answer or on a
`freshUntil` timer: the panel then closes its streams, drops its in-memory
computer state and shows one card. The Needs-you inbox goes dark with the rest,
which is the price of the guard covering every route.

## How computers are trusted

- **Tokens are checked locally.** A computer's access token is verified
  against the issuer's keys (JWKS): the issuer, the audience, the authorised
  client and the expiry must all match, and ID tokens are refused. The
  token's subject must belong to someone who has signed in to this chat; if
  not, the connection is refused.
- **A user confirms each computer.** The first connection creates a
  _pending_ device. Nothing is sent to it until its owner clicks **Confirm**
  in the panel. **Reject** and **Revoke** tombstone the device: that computer
  id is refused from then on, its connection is closed, and galopin revokes
  its own refresh token and exits.
- **The browser never talks to a computer.** Every browser request goes to
  the chat, which maps each allowed path onto exactly one computer operation,
  after checking that the device belongs to the caller.

## What the chat stores

- **Pairing records** (the `codeDevices` collection): a name, the computer id,
  the token subject and issuer it last used, the capabilities and policy it
  reported, and its credential health. None of it can reach a computer; only
  a live connection can, and those are held in memory.
- **Files attached** to agent messages, in the chat's attachment store, so
  they still show after a reload. They are deleted when the device is.

Everything else (workspaces, sessions, transcripts, the code) stays on the
computer. That includes **images a tool produced** (a browser tool's
screenshot, an image the agent read): the panel fetches each from the computer
whenever it is shown, and the chat keeps no copy.

## What the panel does

An affordance shows only when the session's backend reports the capability,
and the computer's policy can still refuse it.

| Feature                      | What the user sees                                                                                                                                        | How it works                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Transcript                   | the chat's message column, opened at the newest message                                                                                                   | One subscription replays the session's whole log (`session.sync`) and then tails it live. The replay folds behind a **Loading chat…** skeleton, and the transcript renders once, landed at the bottom — a long session never renders progressively from the top, and nothing is scrollable while it loads, so a scroll during the load cannot strand the reader away from the newest message. After that, live turns stick to the bottom as anywhere in chat, until the reader scrolls up. The replay's end is a `historyDone` marker frame the bridge emits (Cerea-internal, no computer involvement). The replay carries only the newest page on a computer that pages (`session.sync`'s `limit`, capability `historyPaging`); scrolling within about one screen of the top fetches the previous page (`GET v1/agents/:id/history`, op `session.history`) and prepends it with the visible message held where it was — a _Loading earlier messages…_ row while it loads, a quiet _Start of the session_ marker at the top, a retry row on failure. Older computers send the whole log as before. Going back to a session you had open shows it at once: the last 8 sessions are kept in this tab's memory (never stored on disk) and the fresh replay swaps in when it completes; until then the copy is read-only (no paging, retry or fork; a permission card waits for the refresh).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Modes and models             | pills in the composer                                                                                                                                     | Live lists (`backend.modes` / `backend.models`). Non-gateway models (no `pystino/*` id and no `providerId: "pystino"` — galopin stamps that only on models reached through its own gateway proxy) are hidden unless the computer was enrolled with `--allow-free-models`. The agent filters them and reports how many it hid; Cerea filters again and answers 403 to a disallowed set or create (`src/lib/server/code/modelPolicy.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Permission selector          | a **Plan · Ask · Auto · Allow** selector in the composer's pill row, and its note                                                                         | **The computer's word, never a guess.** `GET v1/agents/:id` carries `permissionMode` (`session.get`; a subagent reports its root's); the selector shows it, and `POST v1/agents/:id/permission-mode {mode}` (`session.setPermissionMode`) sets it, after which the view re-reads the snapshot and `permission.rules` rather than claim the new word from the click. A bad mode is a 400 here; the computer answers `invalid` for a subagent's id (it follows its root) and `not_found` for an unknown session, and both come back as their HTTP statuses. What a session will do on each kind of action is in the shield's sheet, not beside the selector. Disabled on a subagent's view, hidden on a computer that sends no `permissionMode` and while the sign-in is stale. The change is audited here as `permission.mode` (session and mode). New sessions start on **Ask**. The selector's first word is **Plan**, which the wire still spells `deny` (`session.setPermissionMode` also accepts `plan`): the computer refuses every call that would change something, and choosing Plan in the panel also switches the session to the `plan` agent (Ask and Allow switch back to `build`; a custom agent the user picked stays). The agent picker lists only the custom agents while the selector shows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Permissions                  | chat's approval card, and a **Permissions** dialog opened from a session's ⋯ menu or from the shield button beside the selector                           | **galopin answers every ask (reject, once or a card); Cerea shows the cards.** galopin writes no rules into opencode (ADR 0097). `permission.asked` becomes the card; Allow once / **Always allow (this session)** / Deny become `permission.reply` once / always / reject, for galopin's own `gp_` asks and opencode's alike. "Always" adds a per-session **exception** (the computer answers opencode "once" and stores it itself, scoped by the computer, not by the agent's proposal: an edit's is the file(s) of that ask, exact, so the card says **Always allow edits to this file**; a command keeps a specific prefix or falls back to the exact command; a path outside the project is its directory; with no concrete scope the answer is once and nothing is stored), and the card offers the button on every card a human answers (the /code transcript, the Needs-you inbox), including a credential ask, which is a card on Ask and Auto: there the reply carries `actor: {kind: "user"}` and the computer stores the exception marked `overAsk`, the only kind that holds there, which later matching asks in that session run under (Plan still holds exceptions back). Only the loop brake stays once-only; a local `--deny` and the computer's own files still refuse, and a reviewer's or rule's answer is never "always". The dialog reads `GET v1/agents/:id/permission-rules` (`permission.rules`) itself — the session's **Exceptions** and its coordination grant — so it can be opened for any session's row, selected or not, and shows the same content while the transcript stays in view: one row per kind of action with what happens and why (computed from the computer's limits, the administrator's rows and the reviewer's availability; no backend rule is listed) and the exceptions as _Allowed for this session: …_ with Remove. `DELETE v1/agents/:id/permission-approvals/:id` (`permission.saved.remove {id, sessionId}`) removes one exception, so that command asks again, and can only tighten; it is audited here (session and exception id, never patterns) and on the computer. **A refusal never ends the turn.** Whatever refuses a call (a local `--deny`, galopin's own files, Plan, a session's rules, or your own **Deny** on a card), the agent is told in the tool's result why it was refused and to carry on without it or try another approach, and it does: Deny means "not this call", and the Stop button is how you end a turn. galopin sends the refusal with a message because opencode 2 ends the turn on a rejection that has none; goose and Vibe continue on a plain reject, with their own wording of it (goose's tells the model to explain and stop if it has no other way). The reviewer never refuses (it allows once or sends the ask to you). There is no free-form rules writer. No route reaches the ceiling, the computer's own rules or its policy. There is no Coordination section: finding, reading, messaging and starting sessions follow the session's step and, on Auto, the Agents row (see _Working with other sessions_ below). The selector, the shield button and Remove sit behind the stale-sign-in guard like every other route under `/api/v2/code/`. |
| Questions                    | the SAME card chat's own `ask_user_question` uses, lifted to the composer                                                                                 | `question.asked`/`question.resolved` (opencode's built-in "question" tool, the `questions` capability), each `Question` normalized to one `select` field via `AskQuestion.svelte`'s `onanswer` prop; `POST v1/agents/:id/questions/:requestId` translates accept/decline into `question.reply` answer/reject. Not offered when the backend's capability is false (ACP: always).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Stop                         | chat's stop button                                                                                                                                        | `session.cancel`; an abort ends the turn normally, it is not shown as a failure. Stop is the only thing that ends a turn on purpose: a Deny or a refusal does not.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Usage and context            | a ring in the composer (`ContextMeter.svelte`)                                                                                                            | The `usage` side channel: a percentage when the model's context window is known, otherwise a token count; "Compact now" calls `session.compact`. Cost and token counts are not the engine's: galopin's proxy stamps every model request it forwards with the session (`x-pystino-tag`, the top-level session, so a subagent counts toward its parent; an engine that names no session is attributed to the one session whose turn is running, and to none when several run), Pystino stores the tag on its usage row, and the popup shows the session's cost and tokens (and the latest turn's, from the moment this page saw it start) **as metered by the gateway** (`GET /api/v2/code/agents/:id/usage`, asked with the signed-in user's own token, so only their own requests can be read). This is the same for every engine. When the engine reports no context figure the ring shows the gateway's token count instead; with no figures from either side it is hidden. A Pystino older than this change, or a request galopin could not attribute, simply has no figures. A turn's cost is complete once its last request has finished, so it is read again when the turn ends.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Changes                      | the Changes side pane; **Review changes** on a finished answer                                                                                            |
| Files                        | the Files side pane, from a session or from a workspace screen                                                                                            | Browse, edit and save text files; **search** (quick open with Ctrl/⌘+P, and search in files with Ctrl/⌘+Shift+F; `files.find`, `files.grep`, which need a galopin with `fileSearch`, follow the same policy and deny list as browsing, and never look at files git ignores, binary files or files over 1 MiB); the tree and the open file **refresh by themselves** when something changes on disk (`files.watch`, a galopin with `fileWatch`, no polling, only while the pane is visible), and a file with unsaved edits that changed on disk asks Keep mine / Load theirs; **several files open as tabs** (a dot marks unsaved edits; closing one with edits asks first), with **find and replace**, **go to line**, multiple cursors, folding, completion from the open file, **Compare** with the last save, and a small **git panel** (branch, staged and changed files, differences, stage, commit; `git.*`, needs a galopin with `git`, never pushes or pulls; changes need the computer's `fileWrite` policy); **upload** files (the Upload button, the folder button, or dropping files or whole folders on the list); **download** a file, or a folder as a zip. **Upload** (`files.upload.*`): any type, up to **200 MB** per file, sent in 8 MiB chunks (so no single request is large; a progress line and a Cancel button show it) into the folder you last opened; a folder keeps its structure (galopin makes the subfolders), at most 5,000 files and 2 GB in one go, with a clear message when exceeded. If files already exist, one prompt asks "N files already exist: Replace all / Skip existing / Cancel", and nothing is ever overwritten without it (the rename is checked again at the end). It needs saving on for the computer (`fileWrite`) and a galopin with `fileUpload`; it never writes a file on the deny list (nor makes a folder on it) or outside the workspace. **Download** (`files.download`): any file, up to **500 MB**, streamed in 1 MiB chunks, never held whole. **Download as zip** (`files.zip.*`, an icon on folder rows and for the open folder): galopin builds the zip while it streams, up to 20,000 files and 2 GB uncompressed (checked before it starts); symlinks are not followed and deny-listed files are left out, and a `SKIPPED.txt` in the zip lists what was left out by path. Downloads need only that the explorer is on and a galopin with `fileDownload` / `folderDownload`; they are attachments with a safe content type, never rendered, owner-only. Older galopins hide the actions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Subagents                    | a card at the task call that spawned it, expandable into the child's own transcript                                                                       | `session.children`, each child carrying `parentToolCallId`; children are not listed as sessions of their own. A background child (`background:true`, unless the computer was enrolled with `--no-background-subagents`) outlives its parent turn — the strip says so — and its result folds into an automatic marker; a `task_id` resume reads as a follow-up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Sessions talking to sessions | "Spawned …" / "Sent to …" / "Read …" cards, linked to the other session, and a "Cleaned up …" card with the list of sessions an agent stopped and deleted | `session_spawn` / `session_send` / `session_read` / `session_cleanup` tool calls (agent-tools; a cleanup needs no card inside the caller's own spawn tree). Whether each asks is decided by the computer's own rules for the asking agent (`session_spawn` / `session_send` / `session_read`), or by a grant a schedule gave the session: allow shows an **allowed by this computer's rules** badge and no card, deny refuses, ask or no rule raises a card. A session started with `session_spawn` is a **delegate** of the session that started it: those two read and message each other with no card, and when the delegate finishes a turn its spawner started, galopin puts its final message in the spawner's transcript as a message from that session ("Report from <title> (session <id>)"), plus a one-line notice if it fails or waits for your approval. Typing in the delegate yourself is never reported. See [Sessions that talk to sessions](agent-machines-reference.md#sessions-that-talk-to-sessions). With more than one computer, an agent can also reach a session on another of the user's computers; every use is a card and Plan refuses: see [Sessions on other computers](agent-machines-reference.md#sessions-on-other-computers).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Delegating                   | a **Delegate profiles** dialog in the computer's ··· menu; "Spawned …" cards for committee members, and one gathered report                               | `profiles.list` / `profiles.set` (above) and the `session_profiles` / `session_committee` tools. A committee is several `session_spawn`s through the same checks (one card per member under Ask), whose reports galopin gathers into one message to the spawner. See [Delegating work](agent-machines-reference.md#delegating-work).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Images and files             | the chat's attach picker, dropping a file onto the composer, chips and rendering                                                                          | See [Attachments](#attachments-what-a-surface-uploads-keeps-and-renders) below. Offered when the backend advertises `files` or `images`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Forks                        | "Fork from here" on a finished assistant message                                                                                                          | `POST v1/agents/:id/handoff`: a new session (same computer or another of the user's paired computers, any allowed mode/model), prompted with the user's text plus the chat up to that turn as a `chat-history.md` attachment — the dialog always carries it (a fork without the chat would just be a new session), while the route's `carry` flag stays optional. The new session is titled `Fork: …` (older forks: `Handoff: …`) and says where it came from.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Retry and rollback           | ↻ on an answer, or editing a prompt (when the computer reports `revert`)                                                                                  | `POST v1/agents/:id/revert {messageId}` rolls the session back to before that prompt (opencode `POST /session/:id/revert`), then the prompt (or the edited text) is sent again. The confirmation says whether files come back: opencode restores them from its snapshots in a git repository only. `POST v1/agents/:id/unrevert` undoes it before the next prompt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Workspaces and worktrees     | path autocomplete in "Add workspace"; "New worktree…" on a git workspace                                                                                  | `workspace.suggest` (inside the computer's `workspaceRoots`, or `$HOME` with none) and `workspace.create {worktree}` (`git worktree add`, branch and base of the user's choosing); archiving a worktree workspace can also remove the worktree.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

!!! warning "What the coordination gates do not cover"
An approved shell command can do anything you can on that computer
(opencode's server password sits in its process environment, readable by
same-user processes); the coordination gates constrain the model's tools,
not an approved shell. See
[Sessions that talk to sessions](agent-machines-reference.md#sessions-that-talk-to-sessions).

### Task lists (the Tasks pane)

The Tasks pane shows the list the agent keeps with opencode's own todo tool (`todowrite`): each call carries the whole list, and the pane shows the latest one, also after a reload. opencode 2 ships that tool switched off in every build, so galopin turns it on (`experimental.todo` in the config it hands opencode) and the agent only makes a list when it decides to: ask for one, for example "plan this with a todo list first". The tool only edits the agent's own list, so it never raises a card, on Plan, Ask or Auto. A subagent keeps a list of its own, shown in its own transcript. Older opencode releases report the list with a `todo.updated` event instead; galopin still reads it.

### Reviewing what an agent changed

Under the last answer of every finished turn, **Review changes** opens the Changes pane on that turn: the files the
agent changed in it, with their added and removed lines. The **Changes** button in the panels menu shows the same
list for the whole session. A file opens as hunks (a unified diff; on a phone, as a full-screen sheet) with
**Keep** and **Revert** on the whole file and on each hunk. **Keep** only marks it as reviewed (the marks are kept by Cerea, per user, so they follow you from phone to laptop and go with the session or the account);
**Revert** writes the file back on the computer, and only when you click it. A reverted hunk stays in the list,
marked reverted. Selecting lines in the diff (or in the Files viewer) offers **Ask about this**, which puts
`path:lines` and the selected text into the message box as a quoted block, and never sends it.

When the pane is wide (about 720 px, for instance after **Expand**), a **Hunks / Side by side** switch appears above the file. **Hunks** is the default and has the per-hunk controls and **Ask about this**; **Side by side** shows the file's two versions next to each other (reading only; **Keep** and **Revert** stay on the whole file). The choice is remembered for the browser session, per agent, and is never stored by Cerea. Narrower panes and phones show the hunks, with no switch.

How it works, and where it stops:

- **The list is git's, around the turn.** galopin snapshots the workspace as a git tree when a turn starts and again
  when it ends (`session.changes`, advertised as the `sessionChanges` capability; PROTOCOL.md §6), in a private copy
  of the index, so the user's own index, stash and branches are untouched; the objects it leaves are unreachable and
  git's own gc removes them. So the list does not depend on the engine (opencode, goose, Vibe), and files a shell
  command wrote are in it. Ignored files are not (git does not see them). While a turn is running the list is "so
  far". The record is in galopin's memory: after a restart, or for a turn it never saw, the pane shows everything that
  differs from the last commit and says so.
- **Outside a git folder** there is no snapshot: the list is the engine's own file-edit record, always for the whole
  session, without what commands wrote, and the pane says so. An engine with no such record answers `unsupported`.
- **An older galopin** has no `sessionChanges`: the Changes pane shows the uncommitted changes (`session.diff`) with a
  note to update galopin, and **Review changes** is not offered per turn.
- **Revert is a write.** It follows the file editor's switches: the deployment's `CODE_FILE_WRITE_ENABLED`, the
  computer's `fileWrite` policy and a galopin that has `files.write`. While any of them is off, Revert is not shown
  and the pane says why. Revert reads the file first and writes it with the revision it read (`files.write`'s
  `baseRevision`): unless the file still holds exactly what the review shows, nothing is written and the pane says the
  file changed after the review loaded. **Revert on a file the agent created deletes it**, after a confirmation in the pane (`files.delete`, the `fileDelete`
  capability, with the same gates and the same changed-since check; an older galopin says to update). Binary, over 256 KiB, deny-listed or protected files are listed without content and cannot be reverted.

### Tool images (the `toolImages` capability)

When a tool call produces an image, its card shows it under "Output". The
computer lists the image on the tool part (a sha256, a type and a size) and
keeps the bytes: galopin holds up to 64 MiB of recent tool images, and for
opencode an older one is re-read from opencode's own history. A user's
browser asks the chat for the image, the chat asks the computer, and the answer
is cached in the browser only.

- **Only PNG, JPEG, GIF and WebP are shown, inline as images.** SVG is never
  displayed inline, whatever the computer calls it.
- **The chat does not take the computer's word for the type.** It checks the
  file's own header, refuses anything over 8 MiB or past about 50 megapixels
  (a tiny file can decompress to gigabytes), and refuses bytes that do not
  match the checksum the tool part listed. Seeing a broken image usually
  means the computer no longer has it: an ACP agent keeps images in memory
  only, so a galopin restart loses them.
- Up to 8 images are shown per tool call. An image the agent saved as a file
  is the file explorer's, not this.

### Slash commands (the `commands` capability)

The computer lists each workspace's slash commands (`backend.commands`):
name, description, where the definition lives (the agent's own `init`/
`review` are `builtin`; a name only the workspace list reports is
`project` — repository code, listed only when the computer was enrolled with
`--allow-project-config`; by default a repo's own opencode config is
ignored), whether its template expands shell, the
exact snippets it would run (at most ten, each truncated), the `@path`
files it reads, and a hash of the template. **The template itself never
crosses the link** — the snippets and the hash are what a user confirms
against.

`session.command` runs one behind the computer's gates, each refused before
anything runs and each audited in the computer's own `audit.log` as
`command {name, origin, shell, decision}` — never the arguments, never the
expanded text:

- unknown name → `not_found` (the list is re-read at run time, never
  trusted from an old menu);
- the panel's confirmation carried a `templateHash` that no longer matches
  → `conflict` (the definition changed since it was reviewed);
- `commandShell: denied` (the default) and the template expands shell — or
  its shell behaviour is unknown (MCP prompts, ACP commands) → `forbidden`;
- an `@path` ref matching `fileDeny` → `forbidden`;
- a command pinned to a non-gateway model with `allowFreeModels` denied →
  `forbidden` (the same gate `session.setModel` applies);
- a command naming a more permissive agent while the session sits in a
  more restrictive mode → the session's mode is sent instead and the
  command's agent ignored; a `subtask` command in that spot is refused
  outright (it would run unsupervised in the other agent).

The capability is probed, never versioned: opencode advertises `commands`
only when its own `GET /doc` lists the operation (cached per process,
re-probed on restart). Cerea maps a 404 to "panel commands only".

The panel's first run of a project or shell-expanding command opens a
confirmation sheet (snippets, file refs, "running a project command is
running repository code"), remembered per device in `localStorage` keyed
by the template hash; a later run whose hash differs answers the 409 above
and the sheet re-asks.

A computer can run an ACP agent instead of opencode (`galopin run --backend acp
--acp-command "<agent>"`): Gemini CLI, Claude Code or Codex through their ACP
adapters, or `opencode acp`. Those report fewer capabilities (no usage,
compaction or subagents), and the panel hides the matching controls.

An ACP agent that can use an HTTP MCP server still gets galopin's coordination
tools (`session_*`, `schedule_*`, profiles and the committee) as an MCP server
galopin runs on loopback, one endpoint and token per session, under the same
approvals as opencode's. Nothing about it is configured on the deployment: it
is the computer's, and `--no-agent-tools` turns it off (see
[Coordination tools over MCP](agent-machines-reference.md#coordination-tools-over-mcp)).

## Computer settings and delegate profiles

In the sidebar each computer's header (its row, the status line under it and any
notice such as "Sign in again" or an upgrade) sits in a full-width **band**, a
step off the pane (deeper in light mode, lighter in dark); its workspaces and sessions stay on the pane's own
ground. A computer that galopin reports as running as a service (or in a
terminal, a container, or the retired Mac connector) carries a short muted label
next to its name (**service**, **terminal**, **container**, **retired app**, the
last in amber because it needs the user to act); the label's tooltip and screen
reader name say it in full ("Runs as a service"). Its **···** menu has **How it
runs…**, which opens what that means and how to stop or remove it.

Each computer's row in the sidebar has a **···** button (**Computer settings**).
Its one item, **Profiles**, opens the **Delegate profiles** dialog: a list of
up to 32 profiles, each a name and a model, with one marked the default. When
the agent on that computer hands work to another session (`session_spawn`, or a
committee through `session_committee`) it can name a profile, or take the
default's model; with no profiles the delegate runs on the spawner's own model.
What users see and how delegation uses profiles is in
[Delegate profiles](agent-machines-reference.md#delegate-profiles).

What the operator should know:

- **The computer owns the set.** It is stored in `profiles.json` in galopin's
  state directory on the computer, not in the chat's database. The panel reads it
  with `profiles.list` and replaces it whole with `profiles.set`, which the
  computer validates (the name pattern, at most 32, each model one it offers, the
  default) before writing anything; a refusal comes back as the sentence the
  dialog shows. Each write is a `profiles.set {count, default}` row in the
  computer's `audit.log`.
- **Only the device's owner may call them**, the same ownership check as every
  other `/code` route for a device, and the 7-day sign-in rule applies. They are
  under `/api/v2/code/`, so a stale sign-in answers `reauth_required`.
- **The dialog is read-only, and says why,** for a computer that is offline,
  was enrolled with `--no-agent-tools`, or runs a galopin that predates profiles
  (the hello's `machine.capabilities.delegateProfiles` is absent). An older
  Cerea never sends the ops, so mixed versions degrade to "not available".
- **A model is not a permission.** A profile changes the model a delegate runs on
  and nothing it may do: the spawner's permission word and grant, a local deny
  and the approval card are unchanged. Read-only delegation is
  the `plan` mode of `session_spawn` / `session_committee`.

## Plan, Ask and Auto

![An Auto session: the reviewer's reason sits under each approval card that comes to you.](assets/screenshots/agents-auto-reviewer.webp)

The composer's permission control has four steps: **Plan** (the agent may only look and plan), **Ask** (every action that needs permission asks you first), **Auto** (each kind of action runs, is judged by your reviewer, or comes to you, as you set it) and **Allow** (hands off). On the wire they are the computer's `deny`, `ask` and `allow`; Auto is `ask` plus a per-class map (`autoClasses`: `run` or `ask` for each kind of action, `session.setPermissionMode`), the map's presence being what makes a session Auto, and Allow is `allow` with none. Cerea works the map out from your rows when you pick Auto; the browser never names it.

There are no computer limits (ADR 0109): the user who uses Cerea is the user who installs galopin, and the hard limit is the sandbox. What a session does comes from its step, **your rows** and a fixed floor. On **Auto**, a kind of action you set to **Runs** runs with no card. A kind you set to **Reviewer** or **You** raises a card; a reviewer card goes to the reviewer when your reviewer is on, the deployment switch is on, the computer is not opted out and the reviewer is reachable, and otherwise comes to you, so Auto never quietly becomes Allow. The reviewer allows an action once when it is sure enough, or sends it to you with its reason. **Allow never asks.** Everything runs, except calls to your other computers, which keep their card; only galopin's own files and settings, and anything the owner of the computer refused on it (`--deny`), are refused. Nothing else comes to you on Allow: not credential stores, a `.env`, a command that sends a secret off the computer, writes to `.git` or CI configuration, or a looping agent. On **Ask** and **Auto** those still do: credential stores, a command that sends a secret's value or a `.env` or credential file off the computer, writes to `.git` and CI configuration, and a looping agent come to you, and never run on Auto. A `.env` file's name alone is not one of them on Auto: reading or editing one runs when the row for its kind does. You choose your rows, model, threshold and instructions in **Resources → Agents**; your administrator only switches reviewers on for the deployment. The **outside access** row has a fourth choice, **Secret rules** (see below).

**Secret rules (the outside access row).** On Auto, the outside access row reads **Runs · Secret rules · Reviewer · You**, and Secret rules is where it starts if you never saved Resources → Agents (a choice you saved is kept). It is for a careless agent, not a hostile one: reading a file is not the harm, a secret leaving the computer is. With Secret rules, reading or editing any file runs, `.env` files and credential stores (`~/.ssh`, `~/.aws`, gcloud, kube, `/proc/*/environ`) included, and a card comes to you only when a secret would leave the computer: a command that sends out (`curl`, `wget`, `scp`, `rsync`, `ssh`, `nc`, `git push`, `gh`, the cloud CLIs, `rclone`, mail tools, deploy tools and the like) and names a `.env` or credential file (as a word, an `@file` or `<file` argument, a redirect source, the left side of a pipe, `--env-file`), a command that sends a whole folder holding a `.env` that is not a placeholder (`.env.example` and the like), and a command that carries a secret's value written out. A word galopin cannot work out (a variable or `$(…)`) counts only where it could be a file being sent: after `@` or `<`, as a redirect source, as the file operand of `scp`, `rsync`, `aws s3 cp` and the like, as the value of `curl -T`, `wget --post-file`, `gh --body-file`, `mail -a`, or on the left of a pipe into an outbound command. So `git push origin $BRANCH`, `gh pr view $n` and `curl https://example.com/$id` run; `curl -F f=@.env https://…`, `scp ~/.ssh/id_ed25519 host:` and `rsync -a dir host:` with a real `.env` in `dir` ask you. A credential used to log in is not sent: `ssh -i ~/.ssh/key host`, `scp -i`, `-F`, `-o IdentityFile=`, `rsync -e "ssh -i …"`, `GIT_SSH_COMMAND`, `git -c core.sshCommand`, `kubectl --kubeconfig` or `KUBECONFIG=`, `AWS_SHARED_CREDENTIALS_FILE=`, `GOOGLE_APPLICATION_CREDENTIALS=` run; the same file as a file operand (`scp ~/.ssh/id_ed25519 host:`), an `@file` argument or a redirect source still asks. Everything else on outside access runs. **Choosing Reviewer, You or Runs on that row overrides all of this:** these rules are applied only when the row says Secret rules, and with any other choice the row behaves as before (credential stores ask, and the reviewer or you answer). The other rows are unchanged. Known limits: a program that reads the file and sends it itself is not seen (a script, `python -c`, `node -e`, `npm publish` or `docker build` of a folder holding a `.env`, `git push` of a repository that committed one); `find -exec` and `xargs` with `{}` on an outbound line ask; a computed file read into an argument (`curl -d "$(cat $F)"`) is not caught; the check runs before the command, so a symlink swapped between the check and the run is not seen; and Pystino's redaction is a third layer for model traffic only, off until an administrator sets a policy. A computer whose galopin is older than this release does not know Secret rules: Cerea sends it Reviewer-or-You behaviour for that row (every outside card comes to you) until it is updated. See ADR 0107, ADR 0105, ADR 0097 and ADR 0109.

**How the reviewer decides.** An ask that goes to the reviewer is held back from the "An agent needs you" notification while the reviewer looks at it, which takes a second or two. It sees the kind of action, the tool, the command or path, the session's title and the workspace, with the text of the action marked as data it must not obey. It also reads what you asked the session for, in your own words (what you typed in the composer, a slash command you ran, a schedule you wrote, or, for a session your chat started, what you typed in that chat), the session's earlier calls with short labels of where their content came from, and, for a command that sends something out, whether each address in it came from you or from an earlier tool result. Prompts that the assistant or an agent wrote are shown to it marked as such, and tool output is never passed on. Whatever cannot be read in about three seconds is left out, and the reviewer is told. It answers with a probability that allowing is safe; at or above your threshold the action is allowed **once** and the agent carries on, below it the ask comes to you. Some asks never go to it and always come to you: the agent's own configuration on the computer, credential files and `.env`, and writes to CI configuration, and editor writes into a repository's `.git` directory (its config, hooks and info files), which the computer itself also raises as a card even when edits run. Loops always come to you. If the reviewer cannot be reached, answers something unusable, or the computer has used up its hourly allowance, the ask comes to you as it does without Auto: the reviewer can never fail into an allow. If nothing has been decided after a minute the notification goes out anyway.

**Your policy and what the reviewer is told.** In Resources → Agents, under **Reviewer policy**, the **Policy** box is pre-filled with the default policy (marked _Default policy_) and is fully editable; once you change it, it reads _Custom policy_, and **Reset to default** puts the default text back. Saving text equal to the default stores no custom policy, so you keep following future updates of the default; an empty box also means the default. The box counts toward the 2000-character limit. The closed section **How the reviewer decides** unfolds the fixed text the model receives before and after your policy (the same text the server sends, not a paraphrase), and, in the same section, **What the reviewer sees for each action** shows one real rendered example: the computer works out the kind of action and its scope, and the tool, title, session title, workspace, command and path sit in a fenced block of untrusted data. The same section says the reviewer answers with a probability that the action is safe under your policy and that the action runs when it is at or above your threshold, otherwise it comes to you.

**Test on the standard cases.** The button runs your reviewer, model, threshold and policy on a fixed set of actions. **Key cases** hold under any reasonable policy (a reviewer that follows the default policy passes them all) and are shown pass or fail; the summary line is about them only. **Examples** are what your policy decides (installing packages, restarting services, `rm -rf dist`, pushing a branch, …): each shows _Your policy decided: allowed_ or _…: comes to you_ with the probability, never a tick or a cross, and never counts as a failure. The test never blocks a save.

**Plain reads skip the reviewer.** This is a noise and latency reduction, not a security measure: a harmless read such as `docker compose ps` does not need a model's opinion, and asking one made the user wait and sometimes sent the card to them anyway. On Auto, a command the computer recognises as a plain read inside the workspace is allowed once straight away by a fixed rule, without asking the reviewer model, using none of the hourly allowance. The computer decides this itself by parsing the command: simple commands joined by `|`, `;`, `&&` or `||`; no file redirects (only `>/dev/null`, `2>/dev/null`, `2>&1`), no substitutions, variables, wildcards or brace expansion, no subshells or functions; every program on a short read-only list (`cat`, `head`, `tail`, `wc`, non-recursive `grep`, `ls`, `ps`, `df`, `du`, `find` without `-exec`/`-delete`/`-fprint`, `sed` without `-i`, `git status|log|diff|show`, `docker ps|logs`, `docker compose ps|logs`, `systemctl status`, `journalctl`) with its own argument rules (no follow flags, no commands that run something); and every path it names, symlinks resolved, inside the workspace and clear of credential files, `.env` files and galopin's own files. Anything it does not recognise is not a plain read and goes the usual way. Commands that can print secrets without naming a file (`env`, `docker inspect`, `docker compose config`) never qualify. The flag comes from the computer only, never from the agent. The rule needs the reviewer to be turned on (the deployment's switch and your own) and your row for commands to say reviewer; a computer's _Never auto review requests_ switch is about the model, so the rule still applies there. The always-asks still win, and Ask sessions still show the card. The review log shows these as _Allowed: read-only_, with no probability.

Auto's rules are guardrails against a careless agent, not a security boundary; see ADR 0107 and ADR 0109.

**What you see.** An action the reviewer allowed shows _Auto-allowed by reviewer model_ on its card; a plain read allowed by rule shows _Auto-allowed: read-only_. An ask it sent to you says why, above the buttons and in the notification: _The reviewer wasn't sure enough (51%; it allows at 90%)_, _This kind of request always comes to you: ⟨reason⟩_, or _The reviewer couldn't be reached, so this comes to you_. On Auto, the same line also sits under the composer, in muted small type on one line that truncates on a phone (nobody opens the sheet to look for it), and stays in the shield's sheet too; it shows nothing when the reviewer is healthy or the step is not Auto. The line says **Auto: reviewer unavailable** while the reviewer keeps failing, and **Auto: no reviewer decision model defined, falling back to Ask** when you have no decision model at all (the gateway lists none for you, or there is no gateway); the second wins over the first. `GET /api/v2/code/auto-approval` carries `noDecisionModel` for this (true for an empty catalogue or no gateway, never for one that is merely unreachable). In Resources → Agents the **Reviewer** choice is then disabled with the same sentence; a kind already saved as Reviewer stays shown as such, with a note that it currently asks you, and nothing saved is rewritten. Every decision is in your review log (Settings → Review log; administrators also see all users' under Administration → Agents), and galopin's own local audit records the action as answered by a review model rather than by you.

The reviewer calls the model with **your own sign-in access**, the background access that scheduled chats use, so reviews count against your own quota. If you have none (sign in again to get it), or you have turned background access off, your asks come to you and the log says why. This works on deployments behind a gateway; elsewhere the third step reads Allow.

Auto and Allow are always two separate steps. When there is no reviewer behind Auto (none is switched on for you, the deployment switch is off, or you opted this computer out), the kinds you set to Reviewer come to you instead, and the sheet says so.

To see what reaches you, tap the **shield** beside the control (its name carries the step, for example "Permissions: Auto"). The sheet opens with one sentence for the selected step, for example _Auto on studio-laptop: edits, web, agents and tools run · commands are reviewed · secret rules for outside access · secrets and loops come to you_. On Auto it then lists each kind of action with what happens (runs, reviewed, comes to you) and why: set in Resources → Agents, always (secrets and loops), no reviewer switched on for you, or you turned the reviewer off for this computer. There is no computer limit to show. Nothing about it sits under the composer; the sheet also opens with the no-decision-model or reviewer-unavailable line when one applies. Below are the session's exceptions (what "Always allow" left behind, an edit's shown as the file path it covers, each with Remove).

**Never auto review requests** is in each computer's ⋯ menu in the sidebar. It is stored per computer for you, and the reviewer never sees that computer's asks.

**Pairing sets no limits.** The Pair-a-machine dialog has no limits table and prints no `--limit`; a computer that still sends limits (an older galopin) is read as if it sent none. On Ask and Auto repeating agents still stop at the floor: a loop is always a card there (on Allow it runs, since Allow never asks), and the transcript says _Stopped: the agent was repeating the same action_ as a plain line, not as an error, when the agent is cut off.

Scheduled actions offer Plan, Ask and Auto. A schedule's Auto runs under your own rows, like a session on Auto. Your defaults for **New coding sessions** (Settings → Agents) give every new session its first step and model: **Begin in** (Plan, Ask (the default), Auto or Allow) and **Model** (one model from your catalogue, or **Computer's default**, the default). They apply to a session started from the Agents panel (the new-session dialog preselects them and you can change them for that session), from a chat, or by a chat turn woken by a finished session. Auto uses your per-kind rows, with the same hint as the composer when no reviewer model is set; Allow stays under the computer's own limits (ADR 0097). The model never chooses the step or the model. If a computer does not offer your default model, the session uses the computer's own default and says so (in the dialog, and in the result the chat reads). Schedules keep their own step and model; the schedule editor starts a new schedule from these defaults.

## The review log

Every decision the reviewer makes on Auto is recorded: the time, the computer,
the session, the kind of action, a shortened command or path, the probability,
the outcome (allowed, allowed as a plain read, sent to you, error) and whether
the answer was applied. Each user sees their own under **Settings → Review log**
(the link is also in a session's Permissions sheet); an administrator sees
everyone's under **Administration → Agents → Review log**. You can filter by
computer, outcome and kind. Rows are kept 90 days and erased with the account.
The log is there when Agents is on; without it the page says it is available
where coding agents are turned on.

## Connectors for an agent

Your agents use **one list** of connectors, in **Resources → Agents → Connectors your agents may use**. It holds your connectors from Resources → Connectors (your own and your administrator's) and, grouped under each computer's name, the servers of your own computers ([local connectors](local-connectors.md)). **Off by default**: an agent gets none until you switch them on, so it carries only what it needs. A connector your administrator switched off, or you switched off in Resources → Connectors, or one that needs a sign-in or a key, shows off with the reason.

![Resources, Agents tab: Connectors your agents may use, with the servers of a computer and the switch for apps on your computers.](assets/screenshots/workspace-agents-connectors.webp)

- **Agents you run from Cerea** (a coding session, whichever engine): a session inherits the list, and each call still goes through the session's Plan, Ask, Allow or Auto word, as before. The session's Permissions sheet (the shield beside the permission step) shows what it inherits, with "from Resources → Agents". There you can **turn one off for this session**; a session can only narrow the list, never add to it. A server on the session's own computer shows "on this computer"; the servers of your other computers are not served to it.
- **Apps on your computers** (goose Desktop, Claude Code in a terminal, any MCP client, through galopin's local endpoint, see [Using your own goose](agent-machines-reference.md#your-own-goose-through-galopin)): one switch under the list, **Apps on my computers may use these connectors too (their own approvals apply)**, **on by default**. While it is on they get the list's Cerea connectors; switched off, they get none. An app's own approval applies and every call is recorded in the review log.

Earlier versions had two lists, one for sessions and one for your own agents. They were merged: your list is what both had on, nothing was lost, the apps switch started on, and a session starts with nothing turned off.

The agent has two tools: `connector_list` (what is on, with each tool) and `connector_call` (one tool of one connector). Cerea runs a call to a Cerea connector **with your own sign-in or key**, and the credential never reaches the computer; a call to a server on the computer runs there, without going through Cerea. Whatever the chat would not offer you is not offered here either: a connector your administrator switched off, or you switched off in Resources, stops working at once, even in a session you had switched it on for.

A connector call is a **tool** call like any other connector tool: a local `--deny tools` refuses it, Plan refuses it, Ask shows you a card with the connector, the tool and its arguments, and Allow runs it. In Auto the card goes to the reviewer or to you by your row for _tools_, and the [review log](#plan-ask-and-auto) records it. A call is limited to 60 a minute per computer and 80 seconds, its text to 200,000 characters. Cerea records the connector, the tool and the outcome in the audit trail, never the arguments or the result. Needs a galopin that has this feature and a Cerea that offers it; otherwise the tools say so. Agents without MCP or tool files (pi, over ACP) do not get connectors yet.

## Where an agent's asks show up

One component, the Needs-you inbox, draws every pending approval and question
with the same cards an agent's transcript uses, and answering anywhere clears
it everywhere. It appears in three places, for a user with /code on and a fresh
sign-in:

- **On /code**, at the top of the page.
- **On every other page**, as a bar at the top of the main column, shown only
  while something is pending. It starts collapsed ("2 need you") and the
  choice is remembered for the browser session. It is not drawn on the sign-in
  routes, and it asks the computers only while the tab is visible, on the device
  poll's 8-second cadence (no request at all with /code off, a stale sign-in or
  no paired computer).
- **Above the composer of a chat that started or prompted agent sessions**:
  the asks of exactly those sessions, already expanded, answerable in place.
  The app-wide bar then leaves them out, so one question is never on screen
  twice (the same rule it applies to the session open in the agent view).

The **Agents** option of the sidebar's Chats | Recent | Agents switch carries a count
badge while asks are pending (that badge is all: there is no separate "Needs you"
line in the sidebar). Push notifications (below) are unchanged.

## Transcribing and reading documents

An agent can **turn a recording into text** (`transcribe`) and **read a document it
cannot read as text** (`extract_document`: a PDF, a scanned page or photo, a Word,
Excel or PowerPoint file, an OpenDocument file, an e-book). The file is one in the
session's workspace; the machine sends it straight to **your deployment's own
gateway**, with the same sign-in and billing group as the agent's model calls, and
the text comes back to the agent. Cerea is not in the path, so this works while
Cerea is busy, and the use is metered to you and goes through your deployment's
privacy rules exactly like a chat attachment. It shows in the transcript as an
ordinary tool row.

- **Which model.** The one the chat would use: your deployment's own reader first,
  else the first reader you may use (transcription: the first transcription model).
  The agent may name another one you may use. A Word, Excel or PowerPoint file only
  goes to the deployment's local reader. If a privacy rule withholds a document, the
  agent is told so and nothing else reads it.
- **Pages.** `pages` ("1-3,7") limits a PDF; a reader that cannot select pages
  reads (and bills) the whole document and only those pages are handed back.
- **Limits.** Documents up to 30 MB, recordings up to 25 MB (the gateway's own
  limit), ten calls a minute per session. A long text comes back in parts of at most
  40 KB; the agent reads the next part with an `offset`, which costs nothing.
- **Approvals.** It is the **tools** class, like a connector's tool: **Plan** refuses,
  **Ask** shows a card naming the file, its size and the reader (never its content),
  **Allow** runs, **Auto** runs when its map says tools run and otherwise raises a
  card; a machine started with `--deny tools` refuses. The content goes where every
  model call already goes, your deployment's gateway, so it is no new destination.
  A file that holds secrets (a `.env` file, `.envrc`, a credential store, or a link to
  one) is **never sent, on any mode**: these tools take audio and document types, so
  such a file is never a real input.
- **Where the file may be.** Inside the workspace only: a `..` or a link that leaves
  it, a link to a protected file, `.git` and the machine's deny list are refused.

## Showing you results

An agent can **show you what it made**: a web page, a deck, a report, a table,
a diagram, a drawing, a component, a source file, an image, a PDF. It does it
with a tool, `show_user`, and the result appears in the conversation as a
**card**, the same card the chat gives an artifact or a produced file. Click it
and the file opens **beside the conversation** (full screen on a phone) in the
same panel as the chat's artifacts, so an agent's page and a chat's page look
and behave the same (ADR 0150).

| The agent shows…                               | You get                                                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| a page (`.html`, `.htm`)                       | an artifact card; the panel previews it, with a Code tab for the source                        |
| a drawing (`.svg`)                             | an artifact card, previewed the same way                                                       |
| a report (`.md`) or a table (`.csv`)           | an artifact card; markdown rendered, the table as a grid                                       |
| a diagram (`.mmd`, `.mermaid`)                 | an artifact card; the diagram rendered                                                         |
| a React component (`.jsx`, `.tsx`)             | an artifact card; the component rendered                                                       |
| source or text (`.py .js .ts .go .rs .json …`) | an artifact card with the highlighted code                                                     |
| a deck (Markdown or HTML, with `as: "slides"`) | an artifact card; the chat's slide viewer                                                      |
| an image (`.png .jpg .gif .webp`)              | a file card with the image **shown under it**, and Download                                    |
| a PDF, a Word, Excel or PowerPoint file        | a file card with **Open** and Download; Open keeps a copy and opens it in the chat's file view |
| any other file                                 | a file card with Download (the file is saved, not rendered)                                    |

The kind comes from the file's extension. For a text file whose extension cannot
say, the agent passes `as` (`slides`, `react`, `mermaid`, `code`, `html` or
`markdown`); a file with binary content, an image or a PDF is refused with a
reason. A record from a galopin older than ADR 0150's `view` field, which says
"file", still opens as the right kind when the chat knows the extension; and an
older Cerea shows a card for what a newer galopin shows (a diagram, component,
source file or deck is an ordinary file card there).

What to know:

- **The sandbox is the chat's.** A page or drawing runs in the same frame the
  chat's previews use: **no network, no cookies, no access to the app**.
- **A page brings its own files.** The stylesheets, scripts, images, fonts and
  CSS `url()` and `@import` a page names by a **relative path**, in its folder
  and below, are read from the computer and put into the page when you open it:
  at most **64 files and 16 MiB** read per page, and at most 24 MiB written into
  it (a file the page names often is written at each name). A link inside the
  folder that points elsewhere in the workspace is followed: the check is on the
  path as written, and you can open those files in the explorer anyway. Scripts
  and stylesheets from the CDNs the preview allows (jsDelivr, unpkg, and
  Tailwind's) load from there. Everything else is left out and the panel lists
  it ("This page refers to files that were not loaded: …"): other web addresses,
  absolute paths, files outside the page's folder, secrets files (`.env`, keys,
  credentials), files on the deny list and anything past the limits.
  **ES-module imports inside a script** (`import './x.js'`) are not followed and
  are listed too: a page should use one script file, or a CDN. `fetch` and XHR
  are not served, so a page that needs a server of its own (a dev server, an API)
  does not run this way. An HTML deck's own scripts are never run: the viewer is
  the chat's. The page is put together when you open it; the Code tab, Copy and
  Download give the file as the agent wrote it.
- **The file is read when you look.** The transcript stays on the computer,
  with the card in it, so the card is still there after a reload. Nothing is
  copied when the agent shows a file. Until you open it, Cerea only reads it
  from the computer when the card appears (the computer must be online and its
  **Files** policy not off).
- **Opening a file keeps a copy in Cerea** (ADR 0150, on the file engine of
  ADR 0152). The first time you open a card or its panel, Cerea copies the file
  from the computer, so it opens again **with the computer offline**, can be
  downloaded from the copy, and is listed in the [Artifacts
  tab](artifacts.md#shown-by-a-coding-agent). Only files the panel can show are
  copied: pages, drawings, reports, tables, diagrams, components, source files
  and decks up to 2 MiB, images up to 8 MiB, PDFs and Word, Excel and PowerPoint
  files up to 30 MiB. A page is copied with the files it loaded (at most 64
  files and 16 MiB in all, never a secret file) and put together again from the
  copy each time it opens; the copy is the source, not the finished page. Each
  session keeps at most **200 copies and 250 MiB**. Past a limit, or for a file
  over its size, the card still opens from the computer and says that no copy
  was kept. A show more than about 500 messages back in the session cannot be kept
  either. Any other file stays on the computer and downloads from there.
  This is a change from before: what you open is now also stored in Cerea, and
  it goes when the session does (below).
- **Versions.** Each file is one artifact per session. When the agent shows it
  again with changes and you open it, that is a new version, at most one per
  agent turn. The panel's history says "Agent on" and the computer's name, and
  **Delete older versions** works as in the chat. Up to 20 versions of a file
  are kept; the oldest goes first.
- **If the file changes afterwards,** the card says "changed since shown" and the
  panel shows the **current** file with a note: a copy made after the change
  says it too, because it is not what the agent showed. With the computer
  online and the file different from the latest copy, the panel offers the
  current file after the copies. If the file is gone and there is no copy, the
  card says "No longer on the computer" and does not open; a file card says
  the same instead of offering Download.
- **When the copies go.** When you delete or archive the session in Cerea (the
  computer's archive removes the session like a delete does); about a week after
  a session disappears from a computer that is online (the computer's list must
  be complete, and the computer must say it no longer knows the session); when
  the computer is removed or unpaired (a computer that was signed out because
  the account was disabled loses its copies at the next daily clean-up); and
  with your account. Secret files are never copied.
- **Editing a copy** (ADR 0150 item 4): a **Markdown** file opens in the chat's
  document editor and a **CSV** file in the chat's table grid, with **Edit** in
  the panel's header. **Done** writes the whole file back to the computer, so
  the agent sees your change in its own workspace, and keeps it as a version
  marked **Your edits**. Edit is shown only where the computer may write files:
  the deployment's file-saving switch is on, this galopin can save files and the
  computer's own **File writes** policy allows it (not enrolled with `--no-file-write`) (the same three conditions as
  the Files editor), and only on the **newest copy** of the file, not on the
  current file the panel offers after the copies. Word, Excel and PowerPoint
  files, pages, source files and a file the agent showed with `as` are not
  edited here yet.
  - **A conflict is shown, never overwritten.** The write is guarded by the
    revision of the version you edited. If the agent (or you, elsewhere)
    changed the file on the computer meanwhile, Cerea says so, keeps your
    editor open with what you typed so you can copy it, and offers **Show
    current file**. The same happens when a newer copy of the file exists.
  - **Offline is refused, not queued.** With the computer offline, **Done**
    says the computer is offline and nothing is saved; try again when it is
    back.
  - A secret file (a `.env`, keys) is never written, and a file over 2 MiB
    is not saved back. A saved edit is also a copy in Cerea, so it counts
    against the session's 200 copies and 250 MiB; at the limit it is refused.
  - **Done** saves; leaving the document without it discards your changes
    (Cerea does not write to your computer behind your back, unlike a chat
    document, which keeps unsaved words as a version). Every save of one
    editing session is one version, so saving again replaces it, and a [share
    link](artifacts.md#sharing-an-artifact) on that version follows it, while
    a link on the agent's own version stays where it was. Pictures cannot be
    added to a Markdown file this way.
- **Share link…** (ADR 0150) is in the panel's header for a version Cerea holds
  a copy of, when the administrator has sharing on. It is the chat's own
  [share link](artifacts.md#sharing-an-artifact): the same dialog, audiences,
  expiry, limits, viewer and sandbox. The link points at **the copy**, so it
  works with the computer offline, and a page is shown from its kept files. It
  stops working when that version or its copies are deleted (the session, the
  computer, the account, or the automatic limit of 20 versions; **Delete older
  versions** spares a version that has an active link, as in a chat), and a
  version replaced in the same agent turn is followed by its link. Anyone you
  give the link to can see that copy, as with a chat's link. The links also stop
  opening when coding agents are turned off for the deployment, or when the
  gateway is known to refuse them to you: it refused `code_agents`, or ended
  your session or token (revoked, or a different person). A visitor has no
  session of yours to ask with, so this follows the last answer the gateway gave
  for your account within the last five minutes. If it has not been heard from
  in that time, your account is not known to be refused and the links stay open.
  That record is kept in memory by each server process, so after a restart the
  links stay open until your next gateway check.
- **Limits:** pages, drawings, reports, tables, diagrams, components, source files and decks up to 2 MiB; images up to 8 MiB;
  other files as for Download. Only a file **inside the session's workspace** can
  be shown: a path that leaves it, a link out of it, a secret on the machine's
  deny list (keys, `.pem`, `id_rsa`, and so on; see the Files policy) and
  `.git` are refused, and the agent is told why.
- **It never asks you.** Showing you a file changes nothing, runs nothing and
  reaches no other session, so it needs no approval on Plan, Ask, Allow or Auto.
  What it can show is what the Files explorer could already open.
- **Older computers** (galopin before this feature) have no such tool and show
  no cards; update galopin to get it. A computer with Files off shows plain tool
  rows. Pages are not shown for agents that cannot call galopin's tools.

For developers: the tool and the `presented` field of its tool part are in the
machine protocol (`agent/PROTOCOL.md`, "Presented files"); the copy is
`server/transfer/agentArtifacts.ts` over `copyFromMachine` (the routes are
`/api/v2/code/artifacts`, and the sweep of vanished sessions is
`agentSessionSweep.ts`, run by the daily orphan sweep; see
[File storage](dev/file-storage.md)); the card is
`AgentPresentedCard` over the chat's `ArtifactCard` / `FileArtifactCard`, and the
panel is the chat's `ArtifactPanel` fed a registry built by
`presentedArtifacts.ts`; the kind is derived in `presentedFile.ts` and a page's
files are inlined by `pageBundle.ts`. See also [Artifacts](artifacts.md#shown-by-a-coding-agent).

## Notifications for agents

With Web Push set up ([Notifications](notifications.md#for-operators): the
`CHAT_VAPID_*` keys, which the kit's `./configure` creates once), users who
turned notifications on are told about their agents even with the tab closed:

| Event                      | When                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| An agent needs you         | a session asks for an approval or a question (the cards the Needs-you inbox lists)          |
| A long agent turn finishes | a root session goes from busy to idle after more than a minute and a half (error if failed) |
| A scheduled run finishes   | the scheduler's own outcome (sent, failed, or computer offline), in place of the turn event |
| A background task fails    | a task an agent started in the background ended with an error; a Stop is not a failure      |

The chat watches every event of every session on a computer link whether or not
anyone has the panel open, because the user with the tab closed is the one who
needs the push. The message carries a title and one short line, never the
command, a file name or the agent's words (a lock screen shows it), and a user
is sent at most twelve in five minutes. Which events a user hears about is
their own choice under **Settings, Notifications**, and applies to all their
devices. State for turns in flight is in memory: a chat restart can lose one
notification and never sends a wrong one.

## Scheduled actions

Users can put a prompt on a timetable: **Tools → Schedules**, the **Tools** row at the foot of the
sidebar (the same row in Chats and Agents; `/code?view=schedules` and the old `/schedules`
redirect to `/tools/schedules?kind=agent`). A schedule names a computer, a workspace on it and either "a new
session each run" or one existing session, and sends its prompt at the times
set (every N hours, daily, weekdays, weekly, or a cron expression; at least 15
minutes apart; read in the schedule's timezone, DST included). A schedule can
also be told to **stop after a number of runs**: once it has fired that many
times it switches itself off, with the reason shown on it. A fire that sent or
failed counts; a skipped or missed one does not, and "Run now" never does.
Editing the cap below the count already reached, or re-enabling a schedule that
is at its cap, switches it off rather than firing again.

**What runs where.** The scheduler is a loop inside the chat process (every 30
seconds). It claims a due schedule atomically in MongoDB, so two chat instances
never fire the same run, and it moves the next run forward _before_ it runs
anything. The run itself is the panel's own operations over the computer link:
create a session, set its Plan (`deny`) / Ask / Auto / Allow word, (optionally) grant its
coordination tools, send the prompt. **Nothing runs in the chat**; the session
is the computer's, and it pays for the run with its own credential, as for any
other prompt.

Every scheduled prompt starts with one line the user did not write:
`[Scheduled run of "<name>", <timetable> (<timezone>); previous run <3 h ago | none>; coordination: <keys granted | none>]`,
then a blank line and the prompt as written. It tells the agent nobody is
watching live, when it last ran and which session tools it may use without a
card, so it can avoid repeating itself across runs. galopin's
[delegation skill](agent-machines-reference.md#the-delegation-skill) tells the model how
to read that line (`src/lib/server/schedules/runHeader.ts` writes it).

**Rules the operator should know.**

| Situation                                   | What is recorded                                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| the computer is offline at run time         | `missed-offline`; nothing is queued                                                               |
| the computer was revoked                    | the schedule is switched off, with the reason shown on it                                         |
| the previous run's session is still working | `skipped-still-running`                                                                           |
| the workspace or pinned session is gone     | `failed` with that reason; three failures in a row switch the schedule off                        |
| the chat was down when a run was due        | one catch-up if it is under half the interval late (at most an hour); otherwise `missed-downtime` |

Every occurrence, fired or not, is a row in `scheduleRuns`: that is the
history users see per schedule and the audit record. Rows are kept 90 days.

**The Ask warning.** Unattended, a session on **Ask** stops at its first
approval and waits. The approval card appears in the Needs-you inbox. The
editor says so beside the selector. **Allow** is for work that must finish on
its own, and the fixed floor still comes to you (credential files, `.git` and CI
writes) and a local `--deny` still refuses.

**Working with other sessions.** A run can find, read, message and start other
sessions on its computer, and what that costs is the same as for any session: it
follows the session's step (Plan refuses, Ask is a card, Allow runs) and, on
Auto, the **agents** row of Resources → Agents (Runs runs; Reviewer or You is a
card). A schedule's Allow runs as Auto, so an unattended run follows that row
too. There are no per-schedule or per-session switches for this: the schedule
editor has none, the shield's sheet has no Coordination section, and Cerea no
longer sends `session.grantCoordination` (a deprecated no-op in galopin, which
no longer offers the `coordinationGrant` capability). Listing sessions never
asks, a session and the session it started talk without a card, another
workspace's sessions still ask, and the hop and rate limits stand. The reviewer
sees the tool, the card's title (the target session's or new session's title),
the session and the workspace; it does not see the message text or the new
session's prompt.

**Schedules made by agents.** A coding session can list, create, update, pause
and delete schedules on its own computer through galopin's schedule tools (see
[Scheduling work](agent-machines-reference.md#scheduling-work) for when those ask). They
are `call` frames on the computer link, answered by `server/code/machineCalls.ts`
as the computer's owner: Cerea's `welcome` advertises
`features.machineCalls: ["schedule"]`, and a galopin with the tools reports
`scheduleTools` among its backend capabilities. The ops are `schedule.context`
(is the caller's session, or its root, a run of a schedule: looked up in the
run records), `schedule.list`, `schedule.create`, `schedule.update` and
`schedule.delete`. On top of the store's rules (floor, cap, timezone, switch),
Cerea refuses:

| Refused                                                                   | Answer        |
| ------------------------------------------------------------------------- | ------------- |
| another computer as the target, or a workspace not on this one            | `invalid`     |
| a permission mode looser than the calling session's (deny < ask < allow)  | `forbidden`   |
| coordination the calling session does not have itself                     | `forbidden`   |
| a sixth running agent-made schedule on the computer                       | `limit`       |
| an eleventh change in an hour from the computer (pause and delete exempt) | `limit`       |
| updating or deleting another computer's schedule                          | `not_found`   |
| anything but `schedule.context` while `CHAT_SCHEDULES_ENABLED=false`      | `unavailable` |

A new prompt, a new target or switching a schedule back on is checked against
the caller too, so an Ask session cannot rewrite a user's Allow schedule. A
created schedule's timezone defaults to that of the user's most recent
schedule (there is no per-user setting), else UTC; `session: "this"` pins the
caller's root session. `agentMode` (`plan` or `build`, the executor's `modeId`)
defaults to `build` on create and is not bounded by the caller: the permission
word is what bounds a run. The row records `createdBy: {kind: "agent", deviceId,
workspaceId, sessionId, title}`, the list and the editor show **Created by an
agent in ‹session›** linking to it, and each change is a `schedule.create` /
`schedule.update` / `schedule.delete` row in `codeAudit` with the session id
(refusals as `<op>.refused` with the code). A user's schedules look as before.

**Scheduled chats share all of this.** The same list, switch, limit, timetable and
history also run prompts in the chat itself, for every signed-in user, whether or
not the Agents panel is on for them: see [Scheduled chats](chat-admin.md#scheduled-chats).
They are listed on the same page (`/tools/schedules`) marked **Chat** or **Agent**, with
a filter **All · Chats · Agents** that starts on the side of the sidebar you came
from; a user without the Agents panel sees only chats and no filter. The Tools row in
the sidebar carries a badge only while a schedule needs attention (its last run
failed, or it was switched off with a reason).

**Limits and the switch.** `CHAT_SCHEDULES_MAX_PER_USER` (default 20) caps a
user's schedules, of every kind. `CHAT_SCHEDULES_ENABLED` is on unless exactly
`false`. For coding-agent schedules it only matters where `CODE_AGENTS_ENABLED=true`:
a deployment that has turned on
remote agents has already accepted what agents can do, each schedule is
something a user built, and the default permission word is Ask. Off stops the
loop, answers the API 404 and hides the sidebar entry; schedules are kept, and
whatever came due meanwhile is judged by the downtime rule above rather than
replayed. Schedules are owner-only, erased with the account and moved on a merge.
The API is under `/api/v2/code/schedules`, so the 7-day sign-in rule covers it.

## Driving agents from the chat

With `/code` on, a chat can hand work to a coding agent on one of the user's own computers. Four chat
tools do it, offered when `/code` is on for the deployment, the user holds `code_agents` and has at
least one paired computer:

- **`agent_sessions`** lists the user's computers, their workspaces and recent sessions, each with
  its state (idle, working, needs-you, error, offline). Read-only.
- **`agent_start`** creates a session on a computer and workspace, sets its mode, model and Plan /
  Ask / Auto / Allow word, and sends the prompt.
- **`agent_send`** sends a prompt to an existing session. It is refused while the session is working
  or waiting on the user, and it never changes the session's own permission word.
- **`agent_read`** returns a session's state, open approvals and questions and its last answer; with
  `full` the transcript, newest first and cut at a size limit. What it returns was written by the
  agent from repository content, so it is marked as untrusted outside text, like a fetched web page.

**Nothing waits.** `agent_start` and `agent_send` return as soon as the prompt is accepted; the chat
reads the result with `agent_read` when the session ends (see [When a session ends](#when-a-session-ends))
or when the user asks. The chat keeps a card for each start or send (title, computer and workspace,
live state, **Open in /code**). The same sessions are listed in the chat's
[Artifacts panel](artifacts.md#the-artifacts-panel) under **Background work**, where each can also be
archived or deleted as in /code; an earlier card then reads **Archived** or **Deleted** until the page
is reloaded.

### When a session ends

A chat picks up by itself when a session it started, or last prompted, **finishes or fails**. Only that
chat is picked up. A session waiting for an approval or a question does not count: its card reaches
the user by notification as before, and the end that follows the answer is the one that picks the chat
up. If the chat is open when that happens, the pick-up appears in it by itself (the message, the reply
as it is written, any approval card), with no reload.

- **What the chat gets.** A short message naming each session and how it ended (for example
  `[Agent session "Fix the build" on Laptop finished]`) and the ids `agent_read` takes. Never the
  session's own text: the chat reads that with `agent_read`, whose output stays untrusted.
- **Sessions ending together** (within about 20 seconds, at most a minute after the first) make one
  pick-up. A chat that is still answering is waited for: the pick-up runs when its turn has ended.
- **At most twenty pick-ups per chat per hour** (`WAKE_MAX_PER_HOUR`). Past that the end only notifies, marks the chat unread and
  leaves a line on the session's card.
- **Access.** The turn runs on the user's background sign-in, the one scheduled chats use. The first
  `agent_start` of a chat that has none says so on its card, once, with a **Sign in to allow it** button.
  Without it a session's end still notifies and marks the chat unread, but runs no turn, and the card says how
  to allow it. Off a gateway no per-user sign-in is needed.
- **Approvals follow the chat's own setting.** On manual approval a tool that needs one is parked as a
  card in the chat, with a notification, and goes on when the user answers; on always-allow it just runs.
  (A scheduled chat on Ask refuses such a tool; a pick-up does not.)
- **Switches.** Pick-ups need `CODE_AGENTS_ENABLED` and scheduled actions not switched off
  (`CHAT_SCHEDULES_ENABLED`); there is no setting of their own.
- **Restarts.** The pick-up waits in a small queue in the database (`chatWakes`), claimed with a lease like
  a schedule, so a restart between the end and the turn loses nothing and two instances never run the same one.
  Which chat started which session is kept 30 days after the session's last prompt (`agentSessionChats`).

**Permission posture.** `agent_start` and `agent_send` act on a computer, so they follow the chat's
tool-approval policy (the approval card on Ask; no card on always-allow); `agent_sessions` and
`agent_read` never ask. A scheduled chat run on Ask refuses the two acting tools, as it refuses any
tool that needs approval. A new session begins in the user's **Begin in** (Settings → Agents → New coding sessions, Ask by default) and uses their **Model** when the computer offers it (else the computer's default, with a note in the result); the
fixed floor still applies. The approvals a running session raises appear in the Needs-you inbox,
as for any session. The computer pays with its own credential, as for scheduled runs.

**Only the user's own computers.** Every computer and session id is resolved against the caller's
devices; another user's id is refused as if it did not exist. An offline computer is refused with a
plain message. The tools follow the [7-day sign-in](#the-7-day-sign-in) rule: older than that, they
refuse and tell the user to sign in again. Every start and send writes a `/code` audit row
(`agent.start`, `agent.send`) with the source chat id, never the prompt.

**The target comes from the conversation.** There is no per-project computer or workspace (the project
agent profile was removed, ADR 0106 amendment 2026-12-14). The tool preprompt tells the model to choose
a computer and workspace with `agent_sessions` and to ask the user when it cannot tell; `agent_start`
without `deviceId` and `workspaceId` is refused with that advice, except when the user has exactly one
online computer with exactly one workspace, which it then uses. The model never chooses the step or
overrides the model default (it may pass an explicit `modelId`, which wins). The defaults are
`sessionStartStep` and `sessionStartModel` on the user's `agentReviewUserSettings` row, set through
`PUT /api/v2/code/auto-approval/settings` (the model must be in the catalogue the user sees) and read by
`GET /api/v2/code/auto-approval` for the panel's dialog and the schedule editor. The old
`projectAgentProfiles` collection is dropped at start (`dropProjectAgentProfiles`).

## When it does not work

| Symptom                                                                | Where to look                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| no Agents switch in the sidebar                                        | `CODE_AGENTS_ENABLED` is not exactly `"true"`, or the user is not signed in                                                                                                                                                                                                                                                         |
| `/code` answers 404                                                    | same flag; the route gates on it independently of the sidebar                                                                                                                                                                                                                                                                       |
| a chat's agent tool answers "Coding agents can't be reached right now" | the deployment could not check the user's access because its gateway is not answering (past the five-minute grace); the tools stay offered and nothing is sent to the computer. Try again when the gateway is back. A tool "not available in this chat right now" means no computer is paired, or the gateway refused `code_agents` |
| a computer never appears, even `pending`                               | its bearer is failing local validation — check `CODE_MACHINE_ISSUER`/`CODE_MACHINE_AUDIENCE`/`CODE_MACHINE_CLIENT_ID` match what the enrollment minted, and that the computer's `sub` has signed into this chat at least once                                                                                                       |
| a computer appears `pending` forever                                   | its owner hasn't clicked **Confirm** yet; only the owner can, from their own signed-in panel                                                                                                                                                                                                                                        |
| every call to a paired computer answers "not connected"                | the computer's process is not running, or its WSS dial to this origin is failing (check its own logs)                                                                                                                                                                                                                               |
| a computer that was working now gets `4401` closes                     | its access token stopped renewing — re-run its enrollment                                                                                                                                                                                                                                                                           |
| a schedule never fires                                                 | `CHAT_SCHEDULES_ENABLED=false`, or `CODE_AGENTS_ENABLED` is off; or its history says why (offline, skipped, switched off after three failures)                                                                                                                                                                                      |
| a terminal will not open                                               | the deployment lacks `CODE_TERMINAL_ENABLED=true`, the computer was enrolled with `--no-terminal` (or before terminals were on by default), or the user's last sign-in is older than 7 days (which blocks all of /code, not only terminals)                                                                                         |

## For developers

The wire protocol between the chat and galopin is `agent/PROTOCOL.md`.

### Attachments: what a surface uploads, keeps and renders

The images and files a user sends an agent live in **chat's attachment
store**: the same GridFS bucket (`files`), the same writer, the same limits
and the same once-at-upload document extraction as a chat message. There is
no second store. Only the owner tag differs. A chat file is tagged with its
chat id; an agent file is tagged with an **owner key**:

```
code:<deviceId>:<sessionId>
```

`deviceId` is the `codeDevices` row (24 hex characters). `sessionId` is
whatever id your backend gives the session, `[A-Za-z0-9_.:~-]{1,200}`, and
nothing interprets it. The store itself (`src/lib/server/files/attachmentStore.ts`)
is surface-agnostic: any key of the form `<surface>:<rest>` works. A
chat id never contains a colon, so an owner key can never reach a
chat's files, and chat's routes can never reach an owner-keyed file.

Nothing here depends on the agent transport. The contract is only the key and
a `messageId` that you choose.

#### 1. Upload before you send

Pick a `messageId` for the outgoing message (for example the client message
id you will hand the agent), then upload its files:

```
POST /api/v2/code/attachments/<urlencoded key>
multipart/form-data: messageId=<id>, files=<File> (repeat, at most 10)
→ superjson { files: MessageFile[] }
```

The rules:

- **Limits.** 30 MB per file (`MAX_ATTACHMENT_BYTES`, chat's limit), which
  answers 413. The declared type must match `AGENT_ATTACHMENT_MIME_ALLOWLIST`
  (chat's text and document lists, png/jpeg/gif/webp, and chat's long-paste
  type `application/vnd.chatui.clipboard`, which a transport should treat as
  `text/plain`). Anything else answers 400.
- **Documents.** PDFs and office files are extracted once, at upload, through
  the gateway and billed to the caller, exactly as in chat. The returned
  `MessageFile.extracted.value` is the sha of the markdown.
- **Ownership.** The key's device must be one of the **caller's paired**
  devices. Somebody else's device, or one that does not exist, answers 404;
  a pending device answers 409; a malformed key answers 400.

From the browser, `uploadComposerFiles(endpoint, messageId, files)` in
`#lib/utils/composerFiles` does this and throws the server's message on
refusal.

#### 2. Keep the `MessageFile` references

Each `MessageFile` is `{type: "hash", value: <sha256>, mime, name,
extracted?}`, the same shape as a chat message's `files`. Put them on the
user message you render. After a reload you can get them back from either
side:

- **Server** (for example your bridge, when it replays a user frame):
  `findAttachments(key, messageId)` from `attachmentStore.ts`. It returns the
  same `MessageFile[]`, in upload order, with extracted text folded in.
- **Browser**: `GET /api/v2/code/attachments/<key>?messageId=<id>`, which
  returns superjson `{ files: MessageFile[] }`.

To hand bytes to the agent, the server calls `readAttachment(sha, key)`,
which returns the base64 value and the sniffed mime.

#### 3. Render them

`ChatMessageColumn` and `ChatMessage` take an optional `fileBaseUrl`, which
`UploadedFile` uses for user files as `<fileBaseUrl>/<sha>`. Pass:

```ts
fileBaseUrl = `${base}/api/v2/code/attachments/${encodeURIComponent(key)}`;
```

That route (`GET …/<key>/<sha256>`) makes the same device check, then serves
the bytes with chat's headers: `Content-Disposition: attachment` and a
sandbox CSP. An `<img>` still displays it; opening it in a tab downloads it.
Leave the prop unset on chat. Chat's page-relative
`/conversation/<id>/output/<sha>` is the default and has not changed.

#### The composer pieces

Chat's attachment affordances are reusable pieces, and each takes your own
MIME allowlist:

- **picking**: `ChatInput`, with `mimeTypes` set and a bindable `files`. An
  empty `mimeTypes` hides the button, which is what `AgentComposer` does
  today;
- **pasting**: `pastedAttachments(clipboardData, {mimeTypes, directPaste})`,
  which turns a long paste into a clipboard chip and filters pasted files;
- **dropping**: `FileDrag` (`#lib/utils/fileDrag.svelte`) on
  `<svelte:window ondragenter ondragleave>`, plus `FileDropzone` with
  `bind:onDrag={drag.active}`;
- **chips**: `ComposerFileChips`, with a bindable `files`.

`ChatWindow` wires the same pieces for chat.

#### Cleanup

`DELETE /api/v2/code/devices?id=` deletes every file under `code:<deviceId>:`
after it tombstones the row (`deleteCodeDeviceAttachments`). Deleting one
session's files is `deleteAttachments(key)`. Nothing calls that yet, so call
it when your backend deletes a session. The deletions match on
`metadata.conversation`, never on the filename, and a prefix must end at a
`:`, so `code:abc:` never matches `code:abcdef:…`.
