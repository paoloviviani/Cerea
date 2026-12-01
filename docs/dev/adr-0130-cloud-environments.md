# ADR 0130 (draft): cloud environments, class P of ADR 0115: hosted galopins (several per user), in gVisor, behind an egress allow-list

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0130-cloud-environments.md` by the owner, like
  `adr-0128-handback-readopts-owned-tabs.md`. Owner decision of 2026-12-01: build it on our own sandbox
  model (containers, gVisor and the manager), replacing "OpenShell evaluation first" in the amendment of
  ADR 0115 and in backlog C116. This amends ADR 0115 for class P only. Phase 1 (this change): the backend
  and a server API. Phase 2 (this change, stacked on it): several environments per user (3 by default, the
  operator's setting) and the Agents panel: Create cloud environment beside Pair, the progress of a new one,
  Stop, Start, Rename and Delete on its machine row. Owner decisions of 2026-12-01 on phase 1, accepted as
  built, with the one change above: empty egress allow-list by default with an opt-in starter list
  (`./configure --cloud-egress-allow starter`), the limits as built, gateway access on the owner's background
  grant for now (an environment's own gateway credential stays a follow-up), amd64 only.
- Related: ADR 0115 (server sandboxes), ADR 0121 (relayed coordination, owner-principal links), ADR 0097 and
  0107 (Plan · Ask · Allow), ADR 0116 (browser use), ADR 0093 (one IdP, no broker).

## Context

A user with no computer of their own has no agent, and a user who has one may not want an agent on it.
ADR 0115 named the answer, a hosted machine per user, and left it open how it enrols, what it can reach and
what it costs. Three things shape it:

- The container runs an agent that reads untrusted content (pages, repositories, tool results) and runs
  commands. Anything inside it can be steered by a prompt injection, so whatever it holds is, for the
  purposes of the threat model, held by an attacker.
- Today a computer enrols by signing in at the identity provider and keeps an IdP **refresh token** on
  disk. A refresh token in the container would be a long-lived copy of the user's identity, usable
  anywhere the IdP accepts it, not only at Cerea.
- The gateway (Pystino) accepts an identity provider's access token, or an API key a user mints by hand in
  its console. Cerea cannot mint either for a user, and this phase changes neither repository's gateway.

## Decision

### The image

`galopin-hosted` (`agent/Dockerfile.hosted`) is built **on** the `galopin` image (`agent/Dockerfile`): the same
galopin, the same pinned opencode, python, node, uv, git and gh, plus headless Chromium and the system
libraries Playwright needs. The browser runtime and Chromium come from galopin's own `browser setup`, run at
build time, so Playwright's version is the one galopin pins and the library list is the one that version asks
for (`install-deps`). They are baked in because the container has no way to the npm registry or Playwright's
CDN. At first start the entrypoint seeds the runtime into galopin's state and links Chromium from the image,
so the browser does not fill the volume. It is amd64 only, and published with each release
(`galopin-hosted:X.Y.Z`, `images.yml`), by exact version, never overwritten.

It runs as uid 1000 with its home on a named volume, a read-only root file system and a small tmpfs. It has
no Docker socket and no host mounts, and nothing in the image or the container's spec can ask for them (the
socket proxy refuses them, see below). Its entrypoint enrols with the one-time code (`galopin cloud-enroll`)
and then runs the agent.

### gVisor is mandatory

Class P always runs under `runsc`. This is a constant in the manager (`P_RUNTIME`), not a setting:
`SANDBOX_RUNTIME` and `SANDBOX_ALLOW_RUNC` apply to class E only, and no environment variable, test or debug
flag reaches the runtime of a machine. Three independent checks:

1. The manager asks Docker for its registered runtimes before every create and start and refuses
   (`runsc_unavailable`, 503) when `runsc` is missing, whatever else is configured. It never falls back.
2. The create body names `Runtime: "runsc"`, and the socket proxy compares against that literal, not against
   its own configurable list: a manager that is wrong or compromised cannot ask for anything else.
3. `./configure` leaves cloud environments off on a host without `runsc` and `./configure --check` reports it;
   `SANDBOX_ALLOW_RUNC` is explicitly not consulted for them.

### Manager and socket proxy

An owner may hold several environments, each keyed by **owner and environment id** (Cerea names the id: its
own 24-hex environment id): `POST /v1/leases` with `kind: "machine"` and `environment`, and `GET
/v1/machines`, `GET|DELETE /v1/machines/:id`, `POST /v1/machines/:id/stop|start`. Every route takes the owner
in the header and finds the machine by owner and id together, so another owner's id is a 404, the same as an
unknown one. Each environment has its own named volume at `/home/galopin` (the home and the workspaces) and
its own container, idle stop and audit trail (the audit's `lease` field is the environment id). The table of
environments is rebuilt from Docker's labels at start (one row per owner and id), so a manager restart adopts
every running and stopped environment instead of removing them (the orphan sweep of class E leaves them
alone).

The per-user limit is `SANDBOX_MACHINES_PER_USER` (default 3, from 1), and the deployment-wide
`SANDBOX_MACHINES_MAX` (20) still caps the total. Cerea counts and refuses first (a clear answer for the
user); the manager refuses again (`quota_user`), so a caller that skips Cerea cannot take more.

`stop` removes the container and keeps the volume; `start` makes a fresh container on the same volume, with
the current spec. `delete` removes both. Every lease, start, stop, delete, settle and exit is audit-logged with
the owner and the actor, never the code.

The socket proxy keeps its label scoping. It learns volumes: create only a managed machine volume (name,
labels, local driver), inspect and remove only volumes carrying the manager's labels, list only with the
labels forced in. A machine's create body is validated field by field: the image on the allow-list, the one
internal network, one mount (its own volume at its home), an environment of ten known names, every
capability dropped, no-new-privileges, no swap, limits within the operator's ceilings, and no bind, device,
privileged mode or host network. Every machine container carries `cerea.sandbox=1`, the instance and
`cerea.sandbox.kind=machine`.

### Limits and idle

Per environment, set by the operator and never by a request: memory (default 4096 MB), CPUs (2), processes
(1024), shared memory (512 MB), and disk (10 240 MB). A local Docker volume has no hard size, so disk is
**reported** (`du` of the home, read while it runs and when it stops) and a start is **refused** above the
limit; it is a soft cap, not a quota. Idle: galopin touches an `activity` file when someone acts on it (a
prompt, a command, a terminal, a running turn). Reads such as a listing do not count, so a tab left open does
not keep it alive. The manager stops an environment whose file is older than N minutes (default 60), keeping
the volume; Start brings it back. A container that exits by itself shows as stopped.

### Egress

The container's only network is `sandbox-machines`, an internal Docker network (no route out) whose only
other member is `sandbox-egress`. Its address is the only place `HTTP(S)_PROXY` points.

The proxy is a small, deny-by-default forward proxy in the manager's own image (`sandbox/src/egress-proxy`,
CONNECT and absolute-URI HTTP, no dependencies), not squid or tinyproxy. The reasons: the allow-list rule that
matters here (an allowed name may not resolve to a private address, and the address checked is the address
connected) is a few lines of code with unit tests and an audit record per decision, where it would be a
configuration language and a log format to learn in the others; it adds no image; and it is the seam where
credential injection will go. The costs are code to maintain and no caching, which this use does not need.

Allow-list: always Cerea's address and the gateway (the kit fills them in as service names on `machines-edge`,
a network shared with the chat, the gateway and the proxy alone, so the proxy reaches nothing else of the
stack), plus the operator's `SANDBOX_EGRESS_ALLOW` (package registries, git hosts), empty unless set. An entry
is `host`, `host:port` or `*.suffix`, and a host without a port allows 443 and 80. An operator-listed host that
resolves to a private, loopback, link-local or metadata address is refused. Every decision is logged with the
destination and never a path.

**Credential injection at egress is not built in this phase.** `injectedHeaders(host, port)` in
`egress-proxy/policy.ts` is the seam: it returns nothing for every destination, so no request is changed.
ADR 0115's rule stands for later: a credential is bound to one endpoint, the proxy adds it only there, and the
container never holds it. An HTTPS tunnel cannot be changed without interception, which is a separate
decision.

### Enrolment: no user secret in the container

The least new mechanism that meets the rule. Cerea mints, galopin trades, and the machine link and the
gateway are reached with what galopin's existing refresh logic already handles.

1. **Mint.** When a user asks for an environment, Cerea writes the environment (one of the user's up to three,
   each with a machine id it names) and a **one-time code** `cenrol_…` (256 bits). It stores the code's SHA-256, a ten-minute expiry and
   no more. The manager passes the code, and Cerea's address, in the container's environment at first start only.
2. **Trade.** `galopin cloud-enroll` reads the code, removes it from its own environment at once (so opencode
   and every command it runs never inherit it) and posts it to `POST /api/v2/code/cloud/enrol`. Cerea marks it
   used in the same atomic write that finds it (two redemptions cannot both succeed), refuses an unknown, used,
   expired or superseded code or an erased account alike, and answers with the environment's own credential
   `cenv_<id>.<secret>` (stored hashed), the machine id Cerea named, the token endpoint and the gateway.
3. **Tokens.** The credential is the "refresh token" of an OAuth-shaped grant at Cerea's own
   `POST /api/v2/code/cloud/token`. galopin's refresh code runs unchanged against it. Cerea answers with a
   **short-lived access token that is the user's own**, taken from the background grant Cerea already keeps for
   scheduled chats. That token is what the gateway accepts, exactly as for a paired computer, and what the
   machine link uses. The user's refresh token stays at Cerea.
4. **Link.** Cerea remembers each handed-out token by hash, with its user, its environment and its machine id,
   until it expires. The machine link recognises such a bearer and accepts it only for that machine id and that
   user (anything else takes the ordinary path, a signature check against the IdP). The machine's row is created
   **already paired** and named "Cloud environment" by Cerea, not by the container: nobody confirms it, and the
   only way to such a row is through the code. It is an ordinary owner-principal machine from then on: the relay,
   approvals and Plan · Ask · Allow are unchanged.
5. **Afterwards.** Once galopin has written its credential file, the manager replaces the container that
   carried the code by one without it, on the same volume. The code was already spent; it should not stay in the
   environment of a process that runs an agent either. A start of an environment that never enrolled mints a
   fresh code, and the old one stops working.

Delete takes the credential away first (revoked, its tokens removed, the machine row tombstoned so its id
cannot pair again, its schedules switched off), then removes the container and volume at the manager. An
environment can revoke itself too (`POST …/cloud/revoke`, RFC 7009). Account erasure and merge do the same.

The three container calls carry no session and no cookie; each authenticates by the secret in its body. They
are exempt from the login wall like the gateway's service calls, and the two that speak OAuth take form
bodies without the cross-site form check, since nothing ambient rides them.

**What is true of gateway access.** It exists only while the owner has a background grant at Cerea (an IdP
that issues refresh tokens, and a login since). Without one the token endpoint says "try again" and
availability reports `sign_in_again`. An environment can be created without one only after a new sign-in. The
gateway's own checks (the account, the group, the quota, `x-bill-to` through the user's default group) apply
to the user's token as to any of theirs. A better design is a credential the gateway issues for the
environment itself, scoped and revocable (an API key with a fixed billing group, ADR 0010); the gateway cannot
mint one for Cerea today (ADR 0046's wall), so this is **owner to confirm** and is the first follow-up.

### Cerea server

`SANDBOX_MACHINES_ENABLED` (already in the manager, refusing) is now real and off by default. It is read from
the process environment only, like the sandbox settings, and it is also the manager's own switch. The
administrator can turn cloud environments **off** for the deployment (`PUT /api/v2/admin/cloud-environments`,
saved in the chat's config), never on beyond the operator's switch. A group is controlled by what already
exists: the gateway's `code_agents` capability, which gates the whole coding-agent surface, cloud environments
included. No separate group switch is added.

The API (every per-environment route takes the environment's id, and looks it up together with the session's
user, so a user can never see or act on another user's: it is a 404, like an unknown id):
`GET /api/v2/code/cloud/availability` (enabled, why not, manager and runsc health, gateway access, the limit
and how many are used, the environments), `GET /api/v2/code/cloud` (the user's environments with their live
state), `POST /api/v2/code/cloud` (create, with an optional `name`; default "Cloud environment",
"Cloud environment 2", …), `GET|PATCH|DELETE /api/v2/code/cloud/:id` (status; rename; stop, delete, unpair),
`POST /api/v2/code/cloud/:id/stop` and `/start`. Stop is allowed when the administrator has turned the feature
off (it only tightens); start and create are not.

**Several per user, and what that touched.** Nothing in the enrolment assumed one: a code, a credential and a
machine row are per environment (the credential names its environment id). Two things did. (1) A user's access
token is one string for all their environments (it is the cached background grant), so the table that lets the
machine link recognise it was keyed by the token alone and would have handed it to whichever environment asked
last: it is one row per token **and environment**, and the link picks the row by the machine id it dials with.
(2) The per-user cap must hold under a race: each environment takes a `slot` (1, 2, 3, …) that is unique per
user in the database, so two creates for the last place cannot both succeed. Deleting an environment revokes its
credential and token rows, tombstones its machine row and removes its container and volume; the user's other
environments are not touched. Account erasure and a merge remove all of them.

**The Agents panel.** "Create cloud environment" sits beside Pair, only when availability says the feature is on
for the user; at the limit it is disabled and says "You have 3 of 3 cloud environments". A new environment shows
its progress (creating, starting, pairing, ready) and then is one more machine in the list. Its row offers Stop
or Start, Rename and Delete (inline confirmation: "Delete this cloud environment and everything in it? Its files
cannot be recovered."), and shows its state (running, stopped by idle, starting, the error), its disk use and,
when the feature is off, a note: with the administrator's switch off, existing environments show as stopped and
can still be deleted. A user whose background sign-in is gone sees "Sign in to Cerea again to use cloud
environments" with the action, not an error.

## Threat model

- **A stolen enrolment code.** Single-use, ten minutes, stored hashed, and valid for one environment of one
  user. An attacker who gets it races the real container: whoever redeems first wins, and the loser sees a
  refusal (the real container's start fails visibly, and the user can delete and recreate). The code travels
  from Cerea to the manager to the container over the operator's own networks, and from the container to
  Cerea over the egress proxy; https is required except on a private network (a single-label name or a
  private address, such as the kit's service names).
- **A stolen environment credential.** It is good at one endpoint and yields the owner's short-lived access
  token, nothing else. Revoked by delete, by the environment itself, or by the loss of the owner's grant. Held
  in the volume with mode 0600, so a prompt-injected agent in the container **can** read it: the damage is
  that its owner's gateway access (quota, models) can be used from elsewhere until the credential is revoked,
  and that a token handed out can be used for the gateway for its lifetime (minutes). It cannot reach the
  user's other computers, their Cerea session, their files or the IdP. This residual risk is why the
  credential is revocable by one click and why egress, not secrecy, is the second line.
- **A prompt-injected agent exfiltrating data.** The container sees the user's project files and whatever the
  agent fetched. It can send them only where egress allows: Cerea, the gateway, and the operator's list.
  Everything on that list is a place data can be sent (a git host accepts pushes), so the list is short by
  default (empty) and an operator's choice. Credential injection at egress (later) keeps the keys for those
  hosts out of the container. Permissions inside the agent (Plan · Ask · Allow, the machine's ceiling) are
  unchanged and still ask.
- **A container escape.** gVisor's user-space kernel stands between the agent and the host kernel; the
  container is non-root with every capability dropped, no-new-privileges, a read-only root, no privileged
  mode, no devices, no host mounts, no Docker socket, a pid and memory limit and no swap. The only paths to
  the host are gVisor's own surface and the proxy's. The manager can ask Docker for only labelled containers
  and volumes, and only with a body the socket proxy accepts.
- **Another user.** Every API call is keyed by the session's user; the manager keys by owner; a token is bound
  to one machine id and one user; the volume is per environment and mounted nowhere else.
- **Resource abuse.** Limits per environment, a ceiling on the count, idle stop, a soft disk cap.

## What is not here (later)

- The administration screen's toggle (the API exists).
- Credential injection at egress (the seam above), for git hosts and approved APIs.
- Packages (ADR 0115's C117), per-project environments, a shared budget with class E (C118).
- The live view of the environment's browser (#214).
- A gateway-issued credential for the environment instead of the owner's token (above).
- A hard disk quota (an xfs project quota or a managed volume driver), and per-user quotas.

## Owner to confirm

Decided by the owner on 2026-12-01 (phase 1 accepted as built, one change):

- The default egress allow-list is **empty**; the kit offers a one-line starter list the operator opts into,
  `./configure --cloud-egress-allow starter` (registry.npmjs.org, pypi.org, files.pythonhosted.org, github.com,
  codeload.github.com, objects.githubusercontent.com). It is never on by default.
- The default limits: 4096 MB, 2 CPUs, 1024 processes, 512 MB of shared memory, 10 240 MB of disk, idle stop
  after 60 minutes, at most 20 environments in all.
- Gateway access rides the owner's background grant (what a user must do: sign in) until the gateway can issue
  a credential for the environment: a backlog follow-up, not this change.
- **Several environments per user**, 3 by default (`SANDBOX_MACHINES_PER_USER`, `--cloud-per-user`), each
  nameable and renameable.
- amd64 only for `galopin-hosted`.
