# ADR 0134 (draft): cloud environments are enabled independently of code execution and can run on their own host (amends ADR 0115 and ADR 0130)

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0134-cloud-environments-topology.md` by the owner.
  Owner decision of 2026-12-02. This amends **deployment topology and enablement** only: ADR 0115's "one manager,
  two classes" holds, and so does everything ADR 0130 decides about what a cloud environment is, what it can
  reach and what enters it.
- Related: ADR 0115 (server sandboxes), ADR 0130 (cloud environments), ADR 0093 (one IdP, no broker).

## Context

ADR 0130 shipped cloud environments (class P of ADR 0115) in v0.69.1 as an extension of code execution
(class E): the chat reached the manager through the `SANDBOX*` settings, `SANDBOX_MACHINES_ENABLED` only counted
with `SANDBOX=local`, `./configure --cloud-environments on` refused anything but `SANDBOX=local`, and the kit
told the containers to reach Cerea and the gateway by the compose service names `chat` and `gateway`. So an
operator could not host cloud environments on a machine of their own, nor run them without code execution, nor
the reverse. Cloud environments are the heavier, longer-lived class (a container per user with a volume); they are
the ones an operator is most likely to want on another host.

## Decision

1. **The manager stays one component** with two classes and **a switch per class**: `SANDBOX_EXEC_ENABLED`
   (code execution, on unless `false`, so every existing install keeps it) and `SANDBOX_MACHINES_ENABLED`
   (cloud environments, off unless `true`). A class that is off answers `403` (`exec_disabled`,
   `machines_disabled`) and `/v1/health` reports both. One instance may serve both or either.
2. **The chat has a setting for each class and reads them separately:** `SANDBOX` with `SANDBOX_MANAGER_URL` and
   `_TOKEN` (unchanged), and `CLOUD_ENVIRONMENTS` = `off` (default) | `local` | `remote` with `CLOUD_MANAGER_URL` and
   `CLOUD_MANAGER_TOKEN`. Process environment only (an administrator's saved setting can still only turn cloud
   environments off, never repoint them). The cloud code never reads the sandbox settings. When both point at the
   same manager it is the same instance, not a duplicate; nothing makes them the same other than naming the same
   address. A mixed or incomplete setting is treated as off with a log line (`[cloud] ...`), as `[sandbox]` does.
3. **Topologies, all supported:** both classes on one manager on the chat host (the default when both are
   `local`: one `sandbox` profile, one token); both on one other host; code execution on one manager and cloud
   environments on another on a different host, each instance with only its class on; either alone.
4. **Reaching the chat from another host.** The compose-internal names do not resolve there, and the gateway
   listens on loopback only. With `CLOUD_ENVIRONMENTS=remote`, `./configure` sets `CLOUD_ENV_CEREA_URL` to the
   public origin and `CLOUD_ENV_GATEWAY_URL` to the public origin plus `/v1` (the gateway behind the same Caddy,
   nothing new is published), and `--check` refuses the internal names. The cloud host's egress proxy lists the
   chat's public `host:port` in `SANDBOX_EGRESS_ALWAYS`. Everything ADR 0130 says about the egress allow-list,
   gVisor-only and the pairing flow is unchanged: the container still gets a one-time code, never an IdP token.
5. **Kit.** `./configure --cloud-environments off|local|remote [--cloud-url URL --cloud-token-env VAR]` is
   independent of `--sandbox` (`on` stays as an alias of `local`). `local` adds the `sandbox` profile whichever class
   is local, and when only cloud environments are local the manager runs with `SANDBOX_EXEC_ENABLED=false` on a token
   of its own (`SANDBOX_LOCAL_MANAGER_TOKEN`), because `SANDBOX_MANAGER_TOKEN` may name another host's manager. The
   standalone host kit (`kit/sandbox/`) is reused for the cloud host rather than duplicated.
6. **The old switch is dropped, not migrated** (owner, 2026-12-02: cloud environments shipped only in v0.69.1, off by
   default, so nothing real depends on it). `SANDBOX_MACHINES_ENABLED` is only the manager's own variable. The chat does
   not read it as a switch: set without `CLOUD_ENVIRONMENTS` it logs one warning at start naming
   `./configure --cloud-environments local` and cloud environments stay off. `./configure` does not migrate it and
   `--check` reports it as an error with that command.

7. **A self-signed manager certificate is an operator opt-in, per class** (owner, 2026-12-02):
   `SANDBOX_MANAGER_TLS_INSECURE` and `CLOUD_MANAGER_TLS_INSECURE`, exactly `true`, https URLs only, process
   environment only. The skip is a dedicated undici dispatcher on that client's requests; `NODE_TLS_REJECT_UNAUTHORIZED`
   and every other outbound call (gateway, OIDC, MCP) are untouched, and the containers' connections to Cerea and the
   gateway are out of scope. It is loud (a warning at each start, a warning in `./configure --check`) and it does not
   protect the bearer token from interception; a verifiable certificate or plain http on a trusted private network is
   the alternative.

## Consequences

- No new image and no second component; a deployment that wants two instances runs the one image twice.
- Two tokens may exist (the chat holds one per manager); the same value may be used for both when one instance
  serves both.
- The trust boundary is what ADR 0130 drew; moving the manager to another host adds one thing to protect, the manager's
  bearer token on the network between the chat and that host (TLS or a private network, as for ADR 0115's remote
  manager), and one thing to allow, the chat's public address in the cloud host's egress list.
- Not decided here and still open: the environment's own gateway credential (ADR 0130's follow-up), and a hosted
  environment's route to a chat that has no public address.
