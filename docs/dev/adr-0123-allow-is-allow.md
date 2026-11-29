# ADR 0123 (draft): Allow is allow: the secrets boundary moves to egress

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0123-allow-is-allow.md` by the owner, like
  `adr-0122-desktop-direct-browser.md`. Owner decision 2026-11-29, recorded verbatim: "Allow is allow,
  full stop". Amends ADR 0097 (the machine ceiling and Plan·Ask·Allow), ADR 0109, and ADR 0121's rule
  that a card is shown on Ask, Auto and Allow.
- Builds on ADR 0097 (one decision, the session's word), ADR 0109 (no machine limits) and ADR 0121
  (relayed coordination and the ticket that proves a person approved it), and on commit a5a260b6
  ("galopin: Allow never asks; only galopin's own files and the machine's denials are refused").

## Context

galopin used to treat a `.env` file as the secret: reading one raised a card in every mode, wherever
it was. That was the wrong boundary. Reading a `.env` is not the problem; a secret leaving the
machine is. Commit a5a260b6 moved the boundary:

- **Local access.** On Auto (and on Allow), reading or editing a `.env`-ish file is an ordinary
  action when there is no credential store (`SecretHit`), no leak and no local deny. Ask still cards
  it, Plan still refuses it, and the file lists (`--file-deny`) are not asks.
- **Going out.** An outbound line that names a `.env` or credential file — as a word, curl's
  `@file`, a redirect, a here-string, a `for` list, the call's working directory, or a symlink/glob
  that reaches one — or holds a word galopin cannot read, is a `secret-value` card. The card names
  the file, never a value. The commit's summary first said "a card in every mode"; its Allow
  short-circuit makes Allow the one mode that does not ask, which is the tension this ADR records.
- **What it cannot see.** An interpreter (`python -c`, `node -e`), `find -exec`/`xargs` `{}`, an
  obfuscated path, a program that reads the file and sends it itself, and text pasted into a
  transcript that leaves by another route. The analysis is a net, not a proof.

The second half of the owner decision is that Allow must never ask. `decide.Decide` returns `once`
right after the two refusals — galopin's own state and configuration (the floor), and the machine
owner's `--deny` classes. Every later lift to a card belongs to Ask and Auto. `decideAsk` answers
galopin's own `gp_` asks once on Allow too.

This is a real reduction in what the guards promised. The per-tool guards that used to card
"whatever the grant" — another workspace's transcript, a send past the hop limit or from a
subagent, a schedule created inside a scheduled run — still compute their card, but on Allow it is
auto-answered and never shown. Wording in ADRs 0097, 0109 and 0121 that promised a card on Allow is
amended by this one.

## Decision

### 1. Allow's word is final

On a root whose mode is Allow (and not Auto), every galopin-internal (`gp_`) ask is answered `once`
and runs: **no card, no permission deny, no scoping to the caller's workspace, no trusted-workspace
flag, no audit entry**. This includes a cross-workspace `session_read` and `session_send`, a
`session_send` past the hop limit or from a subagent, and `schedule_create` from inside a scheduled
run. The guard still runs and still computes its card; `decideAsk` answers it unseen.

Ask and Auto keep their cards. Deny (Plan) refuses as before. The two refusals before Allow's `once`
remain: the floor and `--deny`.

One exception stays: a relayed call to another computer (`metadata.relay`) still shows its card.
ADR 0121 mints the approval ticket only from the reply to that card, so an automatic answer would
only make the call fail. It is the one card an Allow root can still raise, and it is not a local
ask.

### 2. The secrets boundary is egress

On Ask and Auto the secret question is what leaves the machine, not what is read. The outgoing
file check above remains a card there, and a credential store in an outbound line is already a card
through `SecretHit`.

On Allow the standing grant covers egress too. The analysis still runs and still recognises the
line, but the verdict is `once` and no card is shown. That is the decision, not an oversight: a
secret leaving the machine on an Allow run is the risk the owner accepted in exchange for a mode
that cannot stop for an answer. A machine owner who wants a class refused on Allow uses
`--deny secrets`; a session that must not have that reach should not be given Allow.

### 3. The residual risk, stated plainly

A cross-workspace `session_read` can bring another workspace's transcript, secrets included, into
an Allow session; an outbound command in the same run can then send it. Nobody is watching an Allow
run by design. That is the accepted risk.

The owner chose it because Allow is the true hands-off overnight mode. A deny can stop an opencode
run; a card can hang the night, which is the failure Allow exists to avoid. The floor, `--deny`, the
outgoing analysis on Ask and Auto, and the gateway's own redaction remain. They do not turn an Allow
run into a guarded one.

## Consequences

- Allow is usable for unattended work: no card can block a run, including the coordination and
  schedule guards that used to.
- Those guards remain for Ask and Auto; on Allow they are advisory only and their card is answered
  before it reaches a person.
- UI text, `agent/PROTOCOL.md`, `agent/README.md` and the machine reference that promised a card on
  Allow now say Allow never asks.
- A future guard that must hold on Allow cannot be a card. It has to be a scope or a refusal, which
  would be a new owner decision, because this one chose no scoping.
- The egress check is still the boundary for every mode that can ask; its blind spots are documented
  in the user-facing machine reference.

## Alternatives

- **Keep the per-tool cards on Allow.** Rejected: a card can hang the night, the exact failure a
  hands-off mode exists to avoid.
- **Turn those asks into refusals or scopes on Allow.** Rejected by the owner's decision ("Allow is
  allow, full stop"); a refusal can stop an opencode run.
- **Auto-answer local asks but keep cross-workspace and schedule asks carded.** Rejected: the same
  overnight hang, and the list of exceptions would grow again.
- **Record a silent audit instead of a card.** Not chosen: no audit on Allow. It costs a second
  record and the owner wanted none; it can be revisited separately.

## References

- Commit a5a260b6, and the earlier outgoing-file work it builds on (C73, `SecretValueLeak`).
- `agent/internal/decide/decide.go` — `Decide`'s Allow short-circuit, after the floor and `--deny`.
- `agent/permissions.go` — `decideAsk`, the `gp_` answer and the relayed-call exception.
- `agent/agenttools.go`, `agent/agenttools_read.go`, `agent/agenttools_schedule.go` — the
  cross-workspace, hop, subagent and scheduled-run guards whose cards Allow answers unseen.
- `agent/internal/decide/secretvalue.go` — the outbound file check and its documented limits.
- `docs/dev/code-panel.md` "Allow never asks"; `docs/code-panel.md`;
  `docs/agent-machines-reference.md` "A `.env` file is not a credential store".
- ADR 0097, ADR 0109, ADR 0121.
