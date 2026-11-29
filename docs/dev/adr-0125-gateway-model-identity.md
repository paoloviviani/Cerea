# ADR 0125 (draft): gateway model identity is one predicate, and the proxy's provider decides it

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0125-gateway-model-identity.md` by the
  owner, like `adr-0122-desktop-direct-browser.md`. Fix in 0.67.11/0.67.12. Amends the model-policy
  parts of ADR 0089 (the machine vetoes free models) and ADR 0097.
- Builds on ADR 0089 (a machine enrolled without `--allow-free-models` may not drive a model that
  does not bill through Pystino) and ADR 0097 (one decision, the machine's own policy).

## Context

The /code panel offers the models a machine lists. A model that does not bill through Pystino's
ledger and policy is "free": it is hidden from the offer and refused by the drive gate unless the
machine was enrolled with `--allow-free-models`. The agent enforces this; Cerea enforces it again so
an older or modified agent cannot be driven onto one from the panel.

That identity had grown five slightly different predicates: the show/hide filter, the session-create
gate, `session.setModel`, a command's pinned model and a delegate's model, plus the engine-side
stamping. They agreed by accident, not by construction.

**The 0.67.11 hole.** The ACP backend stamped every model an engine offered with the gateway
provider, whatever its `[[models]]` provider was. A Vibe entry under a local provider — or a
session-discovered model that matched no configured galopin-proxy entry — therefore passed as a
gateway model, while local models are forbidden. Stamping answered "which engine is this?" when the
question is "which models are reached through the proxy?".

**The fix.** Engine stamping is per model. Vibe stamps only entries whose `provider = "galopin"` in
its `config.toml`; goose stamps only the models of its galopin custom provider; anything else is
left unstamped. A session-discovered ACP model counts only when it matches a configured
galopin-provider entry. opencode keeps the `pystino/` prefix.

## Decision

### 1. One predicate

Gateway identity is one pure predicate:

```text
IsGatewayModel(id, providerID) := providerID == "pystino" || id starts with "pystino/"
```

Cerea spells it `isGatewayModel`; galopin's gate is `modelAllowed`. No caller re-spells the rule. A
custom model id (`custom:<ObjectId>`) is never a gateway model, even when the provider says
`pystino`.

### 2. The gate and the pins use it

The same predicate decides the offer's filter, session creation, `session.setModel`, a command's
pinned model, a delegate's model and the model list's "how many were hidden". A model the panel
shows is a model the panel may drive, and a model it hides is one the drive gate refuses.

### 3. The machine's offer decides bare ids

An id that does not carry the prefix can still be a gateway model when the machine's own offer lists
it with `providerId: "pystino"` — Vibe's and goose's ids are bare aliases. The drive gate then reads
the machine's offer once (with the workspace when one is named; one retry without it when the
workspace is unknown, as the model lists do). An id the machine did not offer is refused, and an
unreachable machine refuses.

### 4. Engine stamping answers a different question

`Config.ModelProvider(modelID)` is not "is this a gateway model". It answers "is this model reached
through galopin's proxy?", and a comment at the field says so. It is consulted for the engine's own
list and for models a session reports. A local provider's model stays unstamped, is hidden from the
offer and is refused by the drive gate.

## Consequences

- A local/free model is hidden from the offer and refused by the drive gate unless the machine allows
  free models. A gateway model reached through the proxy is offered and drivable even when its id is
  a bare alias.
- The "shown but refused" and "hidden but drivable" classes are gone; tests assert the drive gate and
  the offer agree, and the ACP tests pin per-model stamping (Vibe, goose, a session-discovered model
  and a nil provider).
- A drive check for a bare id now consults the machine's offer: one extra `backend.models` call
  (plus one retry when the workspace is unknown). A failure is a refusal, never a fallback to "allow".
- A new engine or provider must say which models go through the proxy in `ModelProvider`. Copying a
  blanket stamp is exactly the bug this ADR closes.
- opencode's prefix remains, so both forms are accepted. The prefix is opencode's provider namespace,
  not a local filename.

## Alternatives

- **Patch each of the five predicates in place.** Rejected: that is how they drifted; one predicate
  is the fix.
- **Treat every ACP model as a gateway model (the 0.67.11 behaviour).** Rejected: a local provider's
  model passes the free-model gate.
- **Use the id prefix only.** Rejected: Vibe's and goose's ids are bare aliases, so their gateway
  models would be hidden and refused.
- **Use `providerId` only.** Rejected: opencode carries the provider in the id, and older machines
  may omit the field in a hello.
- **Trust the machine's offer in the drive gate without Cerea's own filter.** Rejected: an older or
  modified agent could list a local model as `pystino`; Cerea filters again.

## References

- `src/lib/server/code/modelPolicy.ts` and `modelPolicy.spec.ts` — `isGatewayModel`, `allowsModel`,
  `filterModels`.
- `src/lib/server/code/agentSessions.ts` — `modelDrivable`, the offer read and the workspace retry.
- `src/routes/api/v2/code/[...path]/+server.ts` — the list and drive checks.
- `agent/model_gate.go` — `modelAllowed`; `agent/dispatch.go` — the session, command and delegate
  pins; `agent/agenttools.go` — the delegate model.
- `agent/internal/backend/acp/acp.go` — `Config.ModelProvider`; `agent/vibe_engine.go` —
  `vibeModelProvider`; `agent/goose_engine.go` — `gooseModelProvider`;
  `agent/internal/backend/acp/model_provider_test.go`.
- `agent/internal/policy/policy.go` — `GatewayProviderID`, `FilterModelIDs`.
- Commits b31f0db4 (Vibe's models are gateway models), d89d7da6 (the drive gate reads the offer) and
  3a97bc96 (stamp only galopin-proxy models); `docs/code-panel.md`, `docs/dev/code-panel.md`.
- ADR 0089, ADR 0097.
