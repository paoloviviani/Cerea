# Running the Agents panel

!!! info "For administrators"

    Turning the Agents panel on, what it opens up and what can go wrong. Users want
    [The Agents panel](agents-panel.md), [Permissions](agent-permissions.md) and
    [getting started](agent-machines.md).

The Agents panel drives coding agents that run on **users' own computers**. Each computer runs
**galopin**, one binary that connects **out** to your deployment over a WebSocket and signs in with
its own OIDC credential. Your deployment runs no model for it and keeps no code.

## What gets deployed

Nothing extra: no relay, container or port. The chat process serves the computer link
(`/api/v2/code/machine`, a WebSocket) and the galopin binaries, checksums and installer under
`<base>/galopin/`. If your own reverse proxy lets only some paths through, see
[Your own reverse proxy](deploy.md#your-own-reverse-proxy).

The panel assumes a single chat replica, because the computer links live in one process.

[Cloud environments](cloud-environments.md), where Cerea creates the computer, are set up separately.

## Turning it on

With the deploy kit, run `./configure --agents`, or `./configure --set CODE_AGENTS_ENABLED=true` on an
existing install, then `docker compose up -d`.

| Variable                                            | What it does                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `CODE_AGENTS_ENABLED`                               | Exactly `true` turns the panel on; anything else hides it and `/code` answers 404    |
| `CODE_TERMINAL_ENABLED`                             | `true` allows browser terminals on computers that also allow them. Off by default    |
| `CODE_FILES_ENABLED`                                | The file explorer. On; `false` turns it off for everyone                             |
| `CODE_FILE_WRITE_ENABLED`                           | Saving, uploading and reverting files. On; `false` makes files read-only             |
| `CODE_RELAYED_COORDINATION_ENABLED`                 | Agents reaching a user's other computers. On; `false` turns it off for everyone      |
| `CHAT_AUTO_PERMISSIONS`                             | On; `false` is the kill switch for the approval model on Auto                        |
| `CHAT_SCHEDULES_ENABLED`                            | On; `false` stops scheduled actions and background tasks ([Schedules](schedules.md)) |
| `CHAT_SCHEDULES_MAX_PER_USER`                       | Schedules per user. Default `20`                                                     |
| `CHAT_VAPID_PUBLIC_KEY`, `_PRIVATE_KEY`, `_SUBJECT` | Push notification keys; the kit creates them ([Notifications](notifications.md))     |
| `CODE_GATEWAY_ORIGIN`                               | The gateway address computers are told to use. Empty: the address the browser uses   |

Computer tokens are checked against these. The defaults suit the kit and its bundled sign-in; with the
kit, set the `OIDC_` names in brackets instead.

| Variable                                            | Default                                                 |
| --------------------------------------------------- | ------------------------------------------------------- |
| `CODE_MACHINE_ISSUER` (`OIDC_ISSUER`)               | the chat's own issuer (`OPENID_PROVIDER_URL`)           |
| `CODE_MACHINE_AUDIENCE` (`OIDC_AUDIENCE`)           | `pystino-api`                                           |
| `CODE_MACHINE_CLIENT_ID` (`OIDC_MACHINE_CLIENT_ID`) | `opencode-enrollment`                                   |
| `CODE_MACHINE_FLOW` (`OIDC_MACHINE_FLOW`)           | `auto` (`device` or `loopback` to fix the sign-in flow) |

## Who may use it

`CODE_AGENTS_ENABLED` wins: off, nobody sees the panel. On, a deployment with a Pystino gateway also asks
the gateway for the user's coding-agents right (`code_agents`), granted per group in its console; see
[chat-only users](https://paoloviviani.github.io/Pystino/groups/#chat-only-people). The kit
gives it to new groups by default (`ACCESS_CODE_AGENTS`).

A user without it sees no **Computers** in the sidebar, gets "not available for your account", and every pairing, file,
terminal and schedule request is refused. Their computers stay paired, disconnected, and reconnect when the
right returns. Without a gateway, or with an older one that reports no rights, the variable alone decides.

## Setting up a computer

Users do this themselves: **Pair a computer** prints the command, and a computer paired with it needs no
confirmation. A computer paired any other way waits until its owner confirms it. See [getting started](agent-machines.md) and [Installing and running galopin](galopin.md).

Two sides can each refuse: the computer's own settings (hidden files, terminal, slash-command shell, workspace
folders, local deny of a kind of action), which are stored on the computer and can never be loosened from
Cerea, and your switches above. There are no deployment-wide limits on what an agent may do: a session's
permission step, Auto's fixed policy and galopin's fixed rules decide ([Permissions](agent-permissions.md)).

## The 7-day sign-in

Everything in the panel needs a sign-in within the last 7 days, including the terminal (checked every
minute) and open streams. Computer links are unaffected. It is not configurable. With Authelia, users who
tick **Remember me** get silent re-sign-in after an ordinary expiry.

## Trust

- A computer's token is checked locally against the issuer's keys: issuer, audience, client and expiry must
  match, and ID tokens are refused. Its subject must belong to someone who has signed in to this chat.
- A new computer is **pending** and receives nothing until its owner confirms it. The one exception is a
  computer started with the command from the owner's own **Pair a computer** dialog: it carries a one-time
  code (start galopin within 10 minutes of copying the command; that account only, kept by Cerea only
  as a hash), which needs a sign-in within the last 7 days to make and which a computer's own token
  cannot ask for. It stops working when you sign out, and when you remove or reject a computer. **Reject** and
  **Remove computer** refuse that computer id from then on and galopin revokes its own refresh token.
  On removal Cerea also asks the identity provider to end the computer's sign-in, also when the computer
  is off. Whether and when that ends it depends on the provider, so for a lost computer end the sign-in
  there too. A provider without a revocation endpoint is not asked. Cerea keeps the computer's last token
  for this, encrypted with `CHAT_SECRET_KEY`; without that key it asks only for a computer that is online
  at removal. If the identity provider does not answer, Cerea retries for up to 30 days.
  **Remove computer** is under **Computers** in the sidebar, on the Computers page and on the computer's card in Resources → Local connectors; a
  cloud environment is deleted from the sidebar or the Computers page only.
- **Stop using for agents**, in the same menu in the sidebar and on the Computers page, keeps the computer for its [connectors](local-connectors.md)
  only. Running sessions and terminals stop, or, if the computer is offline, stop when it next connects. Cerea treats
  it as a connectors computer, whatever it reports, until you turn agents on again.
- The browser never talks to a computer: every request goes to Cerea, which checks the computer belongs to
  the caller.
- If the gateway refuses a computer's account (disabled, sessions ended), the computer shows **access
  revoked** until its owner removes it and enrolls again. An expired or rotated token alone only makes it
  renew and reconnect.

## What is stored where

| Where        | What                                                                                                                                                                                    |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The computer | Workspaces, sessions, transcripts, code, tool images, delegate profiles, its policy and local audit log                                                                                 |
| Cerea        | Pairing records (name, id, capabilities), files attached to agent messages, copies of files a user opened from an agent, review marks, the approval model log, schedules, audit entries |
| Gateway      | Model, transcription and document calls, metered to the user and subject to your privacy rules                                                                                          |

Audit entries record actions such as permission changes, saves, uploads and connector calls, never file
contents, prompts or tool arguments. Copies of agent files are stored like chat files, up to 200 and 250 MiB
per session ([File storage](storage.md)), and go with the session, computer or account.

## Terminals

A terminal is an ordinary shell running as the computer's owner: **anyone who controls that user's Cerea
session can run commands there**, with no model and no permission check. It also lets a Cerea session change
the computer's own policy. Turn `CODE_TERMINAL_ENABLED` on only where that is acceptable. Opening and closing
are recorded, never the content.

## Auto and the approval model { #auto-and-the-reviewer }

An approval model is a gateway model of kind **decision** that answers some permission cards on Auto. Switch it on under
**Administration → Agents** (**Let users use an approval model for Auto**). Each user then picks their own model, or
none, in **Resources**, under **For your agents** (**Approval model**).

- **Who pays.** The approval model uses the user's own background sign-in and quota. Users who have none
  get the cards themselves. There is no approval model without a gateway.
- **What it sees** includes commands, paths and the user's own requests: check the model's provider is
  acceptable. Users can exclude a computer.
- **It never fails into an allow.** Unreachable, unsure or over its hourly allowance means the card goes to the
  user. A call to the approval model is given up after a minute (`AUTO_REVIEW_WATCHDOG_SECONDS`).
- **Approval model log.** Administrators see every user's under **Administration → Agents → Approval model log**; rows are
  kept 90 days.

`CHAT_AUTO_PERMISSIONS=false` stops all approval models; Auto's cards then come to users.

## Notifications

With push keys set, users who turned notifications on hear about their agents with the tab closed: an
agent needs them, a turn longer than a minute and a half finished, a scheduled run ended or a background task
failed. A message carries a title and one line, never a command, file name or the agent's words, at most
twelve in five minutes. See [Notifications](notifications.md).

## When it does not work

| Symptom                                    | Check                                                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| No **Computers**, or `/code` answers 404   | `CODE_AGENTS_ENABLED` is exactly `true`; the user is signed in and has the coding-agents right                      |
| A computer never appears, even as pending  | Its token fails the check: issuer, audience and client id, and that the user has signed in to this chat once        |
| Stays **pending**                          | Its owner has not confirmed it                                                                                      |
| "not connected"                            | galopin is not running there, or cannot open the WebSocket (check its log and your proxy)                           |
| Repeated `4401` closes                     | Its token stopped renewing: run `galopin auth login` there; enroll again only if it was revoked                     |
| A chat says coding agents can't be reached | The gateway is not answering (after five minutes of grace)                                                          |
| A chat's agent tool is not available       | No paired computer, or the gateway refused `code_agents`                                                            |
| A terminal will not open                   | `CODE_TERMINAL_ENABLED`, the computer's policy (`galopin policy set --no-terminal`), or a sign-in older than 7 days |
| A schedule never fires                     | `CHAT_SCHEDULES_ENABLED=false`, the panel is off, or the schedule's history says why ([Schedules](schedules.md))    |
