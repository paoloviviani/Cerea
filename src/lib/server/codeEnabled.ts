import type { ObjectId } from "mongodb";
import {
	gatewayServerTurnCheck,
	gatewaySessionCheck,
	recentValidGatewayOutcome,
	recentEndedGatewayOutcomeForUser,
	recentValidGatewayOutcomeForUser,
} from "#lib/server/gatewaySession.ts";
import { isGatewayPreset } from "#lib/server/identity/gatewayLogin.ts";
import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/**
 * The deployment switch for the `/code` remote-agent panel
 * (`CODE_AGENTS_ENABLED`).
 *
 * Off unless explicitly `"true"`: unlike knowledge or memory, this surface
 * needs a person's own machine dialling in over the machine link, and a
 * route that only errors without one is worse than none. Off hides the
 * sidebar row and the route answers 404; the pairing endpoints refuse too,
 * as a backstop.
 *
 * The machine dials out to this deployment itself — no relay, and nothing
 * capability-bearing at rest in Cerea (`#lib/server/code/machines.ts`,
 * `reports/2026-09-24-thin-agent-protocol.md`).
 */
export function codeAgentsEnabled(): boolean {
	return appConfig.CODE_AGENTS_ENABLED;
}

/**
 * Local MCP connectors (`LOCAL_CONNECTORS_ENABLED`, ADR 0102): servers that run on a person's
 * own machine, offered to that person's chat over the machine link.
 *
 * On only when exactly `"true"`, like the agents switch, and independent of it: a deployment can
 * serve connectors machines without the Agents panel. Off, the machine endpoint refuses a
 * connectors-mode machine, the Local connectors tab is hidden and nothing local reaches a turn.
 */
export function localConnectorsEnabled(): boolean {
	return appConfig.LOCAL_CONNECTORS_ENABLED;
}

/**
 * Whether *this person* may use the `/code` panel (ADR 0096).
 *
 * `codeAgentsEnabled()` is the outer switch and always wins: off is off for
 * everyone, exactly as today. When it is on:
 *
 * - with a Pystino gateway (`isGatewayPreset()`), the person's `/v1/me`
 *   `capabilities.code_agents` decides — read through the session's existing
 *   `/v1/me` cache (`gatewaySessionCheck`, at most one gateway call a minute
 *   per session, shared with the sign-in check; this adds no call per
 *   request). The answer is **deny until the gateway says true**, with one
 *   mercy for a blip: when the gateway *cannot be asked* (a network error or
 *   a 5xx, the `open`/`unavailable` outcomes — not a refusal), the session's
 *   last valid answer rides for at most five minutes, the same grace the
 *   machine link's fail-open allows itself (`machineAuth.ts`), so one hiccup
 *   does not hide /code from everyone for the length of the /v1/me cache.
 *   Deny otherwise: no token (nobody to ask), no valid answer yet (first
 *   contact, or the grace has run out), a refusal (401/403, an ended
 *   session — the gateway's newest word about the session), and a
 *   capabilities block that does not grant the flag. The older-gateway
 *   allowance is told apart by the body itself — a body with no
 *   `capabilities` key at all never heard of capabilities and reads as
 *   allowed, while silence inside a present key is a denial
 *   (`gatewaySession.ts` keeps the two apart; the check is always awaited
 *   here, so "not fetched yet" can never reach this decision).
 * - without a gateway (the generic preset, a standalone deployment), the env
 *   switch alone decides, as today.
 */
export async function codeAgentsAllowedFor(locals: App.Locals): Promise<boolean> {
	return (await codeAgentsAccessFor(locals)) === "granted";
}

/**
 * Whether an owner's agent files may still be served on a public link (ADR 0150 item 3): the
 * deployment switch, always; and, with a gateway, the owner's own `code_agents` answer. A viewer
 * has no owner session to ask the gateway with, so the answer is the one this process last got
 * for the owner, within the grace: a known refusal closes the links, whether it is a
 * `code_agents: false` answer or an `ended` one (a revoked token, or a token of a different
 * person: `recentEndedGatewayOutcomeForUser`). An owner not heard from within the grace is
 * *unknown*, and unknown is allowed: the links stay. The record is per process and in memory, so
 * after a restart, or on another replica that has not heard from the owner, the links stay open
 * until the owner's next gateway check.
 */
export function codeAgentsAllowedForOwner(ownerId: ObjectId): boolean {
	if (!codeAgentsEnabled()) return false;
	if (!isGatewayPreset()) return true;
	if (recentEndedGatewayOutcomeForUser(ownerId)) return false;
	const known = recentValidGatewayOutcomeForUser(ownerId);
	return !known || known.capabilities === "absent" || known.capabilities.code_agents;
}

/**
 * The same decision as `codeAgentsAllowedFor`, with the "denied" told apart (the chat's agent
 * tools need the difference): "granted"; "refused" (a definite no: the gateway's word, no token,
 * a session it ended); "unconfirmed" (the gateway could not be asked and no valid answer is within
 * the grace, so nobody can say yes or no). "unconfirmed" is a denial wherever something is done;
 * it differs only in what is said, and in not hiding a tool the person already has.
 */
export async function codeAgentsAccessFor(
	locals: Pick<App.Locals, "sessionId" | "token"> &
		Partial<Pick<App.Locals, "user" | "scheduledRun">>
): Promise<"granted" | "refused" | "unconfirmed"> {
	if (!codeAgentsEnabled()) return "refused";
	if (!isGatewayPreset()) return "granted";
	if (!locals.token) return "refused";
	// A turn the server starts (a wake, a schedule) has no sign-in session: it asks by user, and
	// when the gateway cannot be asked it may ride *that user's* newest valid answer from any of
	// their sessions, within the same grace. Another user's answer is never read.
	const serverTurn = Boolean(locals.scheduledRun && locals.user);
	const outcome =
		serverTurn && locals.user
			? await gatewayServerTurnCheck(locals.user._id, locals.token)
			: await gatewaySessionCheck(locals.sessionId, locals.token);
	// A refusal denies at once; an unreachable gateway rides the person's
	// own last valid answer within the grace, and nothing else does.
	const answer =
		outcome?.kind === "valid"
			? outcome
			: outcome && outcome.kind !== "ended"
				? serverTurn && locals.user
					? recentValidGatewayOutcomeForUser(locals.user._id)
					: recentValidGatewayOutcome(locals.sessionId)
				: null;
	if (!answer) {
		return outcome && (outcome.kind === "open" || outcome.kind === "unavailable")
			? "unconfirmed"
			: "refused";
	}
	if (answer.capabilities === "absent") return "granted";
	return answer.capabilities.code_agents ? "granted" : "refused";
}

/**
 * Whether *this person* may use local connectors, and if not why (ADR 0102, Pystino's
 * `local_connectors` capability). `localConnectorsEnabled()` stays the outer switch; this folds
 * the person's `/v1/me` answer through the same session cache and blip grace as
 * `codeAgentsAllowedFor`. "ok" without a gateway or on a gateway that predates the capability;
 * "not_configured" when the gateway reports neither capability because it has no chat
 * (a misconfiguration, said as such); "not_granted" otherwise.
 */
export async function localConnectorsAccessFor(
	locals: Pick<App.Locals, "sessionId" | "token">
): Promise<"ok" | "not_granted" | "not_configured"> {
	if (!localConnectorsEnabled() || !isGatewayPreset()) return "ok";
	if (!locals.token) return "not_granted";
	const outcome = await gatewaySessionCheck(locals.sessionId, locals.token);
	const answer =
		outcome?.kind === "valid"
			? outcome
			: outcome && outcome.kind !== "ended"
				? recentValidGatewayOutcome(locals.sessionId)
				: null;
	if (!answer) return "not_granted";
	if (answer.capabilities === "absent") return "ok";
	if (answer.capabilities.chat_unconfigured) return "not_configured";
	return answer.capabilities.local_connectors ? "ok" : "not_granted";
}

/**
 * Whether *this person* may add their own providers and models (gateway BYOK,
 * `capabilities.byok` on `/v1/me`). Unlike the other capabilities an older gateway
 * (no `capabilities` key, or no flag) reads as NOT allowed: it is a new grant,
 * never an inherited one. False without a gateway.
 */
export async function byokAllowedFor(locals: App.Locals): Promise<boolean> {
	if (!isGatewayPreset() || !locals.token) return false;
	const outcome = await gatewaySessionCheck(locals.sessionId, locals.token);
	const answer =
		outcome?.kind === "valid"
			? outcome
			: outcome && outcome.kind !== "ended"
				? recentValidGatewayOutcome(locals.sessionId)
				: null;
	if (!answer || answer.capabilities === "absent") return false;
	// The gateway already reports byok false without console access (BYOK is managed
	// in the console); the explicit check keeps this true if that ever changes.
	return answer.capabilities.byok_allowed && answer.capabilities.console_allowed;
}

/**
 * Whether *this person* may use the gateway console (Pystino's `console`
 * capability, `capabilities.console` on `/v1/me`), so the chat shows no link to a
 * page they cannot use. Unlike BYOK, the default is allowed: an older gateway
 * (no `capabilities`, or no `console` flag), no gateway, no token and a gateway
 * that cannot be asked right now all read as allowed. Only an explicit
 * `console: false` hides the console. The deployment's `CHAT_CONSOLE_ENABLED`
 * is the outer switch and is checked by the caller.
 */
export async function consoleAllowedFor(locals: App.Locals): Promise<boolean> {
	if (!isGatewayPreset() || !locals.token) return true;
	const outcome = await gatewaySessionCheck(locals.sessionId, locals.token);
	const answer =
		outcome?.kind === "valid"
			? outcome
			: outcome && outcome.kind !== "ended"
				? recentValidGatewayOutcome(locals.sessionId)
				: null;
	if (!answer || answer.capabilities === "absent") return true;
	return answer.capabilities.console_allowed;
}

/**
 * The /code file explorer (ADR 0090): on with the code panel, unless the
 * deployment switches it off. Each machine can still veto it (--no-files).
 */
export function codeFilesEnabled(): boolean {
	return codeAgentsEnabled() && appConfig.CODE_FILES_ENABLED;
}

/**
 * Saving files from the /code editor (`files.write`, PROTOCOL.md §9.3): on
 * with the explorer, unless the deployment switches it off with
 * `CODE_FILE_WRITE_ENABLED=false`. Default on because the machine's own
 * policy is the real gate: `fileWrite` is on by default and off for a
 * machine enrolled with `--no-file-write`, and that is checked wherever a write is
 * forwarded (and again by galopin).
 */
export function codeFileWriteEnabled(): boolean {
	return codeFilesEnabled() && appConfig.CODE_FILE_WRITE_ENABLED;
}

/**
 * The /code terminal (ADR 0090, PROTOCOL.md §9): the deployment half of the
 * double veto. Off unless explicitly `"true"` — the opposite default from
 * `codeFilesEnabled`, because a terminal is a full remote shell (D6/D7),
 * not a read-only view. The other half is each machine's own policy
 * (on by default; `--no-terminal` turns it off), checked separately wherever a terminal op is
 * forwarded.
 */
export function codeTerminalEnabled(): boolean {
	return codeAgentsEnabled() && appConfig.CODE_TERMINAL_ENABLED;
}

/**
 * Relayed coordination across a person's computers (ADR 0121): on with the panel, unless the
 * deployment switches it off with `CODE_RELAYED_COORDINATION_ENABLED=false`. The deployment's off
 * wins over a person's on (`Settings.relayedCoordinationEnabled`); the machine's own veto
 * (`policy.relayedCoordination`) is a third, per-computer switch.
 */
export function codeRelayedCoordinationEnabled(): boolean {
	return codeAgentsEnabled() && appConfig.CODE_RELAYED_COORDINATION_ENABLED;
}

/**
 * Scheduled actions in /code (`server/schedules/`): on with the panel, unless
 * `CHAT_SCHEDULES_ENABLED=false` (the kill switch, see `schedules/limits.ts`
 * for why its default is on).
 */
export function codeSchedulesEnabled(): boolean {
	return codeAgentsEnabled() && schedulesEnabled();
}
