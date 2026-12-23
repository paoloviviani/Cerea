/**
 * The MCP reverse path, Cerea's half (ADR 0108, item 3; PROTOCOL.md §5 "Machine calls", family
 * `connector`): a coding agent on a machine reaches the connectors its user opted the session in
 * to. The machine lists them (`connector.list`) and calls one tool (`connector.call`); Cerea runs
 * the call with the user's own credentials, which never cross the link: the answer carries tool
 * names, schemas and text, never a header, token or key.
 *
 * Which connectors a session may use is `sessionConnectors.ts` (the user's opt-in, default none)
 * intersected with the chat's resolver (ADR 0104: deployment modes, the user's switches, sign-ins
 * and keys), so another user's connector is never listed and a connector switched off after the
 * opt-in stops working at once. The call is bounded in time and size, audited, and rate-limited
 * per machine. Whether a call needs the user's approval is the machine's decision (the `tools`
 * class, ADR 0107), made before the call is sent.
 *
 * A galopin with the `runTools` capability calls the same connectors on the run's MCP endpoint
 * instead (ADR 0166 step 4, `agentRunTools.ts`); both ways go through `callConnector` below, so
 * the limits, the audit row and the result's text are one and the same.
 */
import { isConnectorsDevice } from "#lib/server/code/deviceMode.ts";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { decide } from "#lib/server/approval/decide.ts";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { CallError } from "#lib/server/code/machineCallError.ts";
import { connectorsNow, localAgentConnectorsNow } from "#lib/server/code/sessionConnectors.ts";
import { callMcpTool } from "#lib/server/mcp/httpClient.ts";
import { listMcpServerTools } from "#lib/server/mcp/tools.ts";
import type { TurnConnector } from "#lib/server/mcp/turnConnectors.ts";
import type { CallErrorCode, CallFrame, CallResFrame } from "#lib/types/machineProtocol.ts";
import { userIdOfOwner } from "#lib/server/identity/personKey.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

export const CONNECTOR_CALL_OPS: string[] = ["connector.list", "connector.call"];

/**
 * A call carrying `args.source === "local-agent"` comes from the user's own agent through
 * galopin's local endpoint (`galopin goose setup`), not from a Cerea session: the connectors it
 * may use are the user's "local agents" list (Resources, Agents), and the audit row says so.
 */
export const LOCAL_AGENT_SOURCE = "local-agent";

/** Cerea's bound on one call; the machine waits a little longer, so this answer arrives first. */
export const CONNECTOR_CALL_TIMEOUT_MS = 80_000;
/** The most text one call hands back; the rest is cut, and says so. */
export const MAX_RESULT_CHARS = 200_000;
/** Calls per machine per minute. */
export const MAX_CALLS_PER_MINUTE = 60;
const MINUTE_MS = 60_000;

export const connectorCallArgs = z.object({
	connector: z.string().min(1).max(300),
	tool: z.string().min(1).max(200),
	arguments: z.record(z.string(), z.unknown()).optional(),
});

const recent = new Map<string, number[]>();

export const TOO_MANY_CALLS = `Too many connector calls from this machine: at most ${MAX_CALLS_PER_MINUTE} a minute.`;

/** Counts one use of the machine's per-minute window; false when it is full. */
export function underRate(deviceId: string, now = Date.now()): boolean {
	const times = (recent.get(deviceId) ?? []).filter((t) => now - t < MINUTE_MS);
	if (times.length >= MAX_CALLS_PER_MINUTE) {
		recent.set(deviceId, times);
		return false;
	}
	times.push(now);
	recent.set(deviceId, times);
	return true;
}

/** Test hook: forget the rate window. */
export function resetConnectorRate(): void {
	recent.clear();
}

type ToolView = { name: string; description?: string; inputSchema?: Record<string, unknown> };

export async function listOne(c: TurnConnector): Promise<{
	id: string;
	name: string;
	summary: string;
	tools: ToolView[];
	note?: string;
}> {
	const base = { id: c.key, name: c.name, summary: c.summary };
	try {
		const opened = await c.open();
		if (!("server" in opened)) {
			return { ...base, tools: [], note: `not available: ${opened.unavailable}` };
		}
		return {
			...base,
			tools: await listMcpServerTools(opened.server, {
				signal: AbortSignal.timeout(20_000),
			}),
		};
	} catch (err) {
		logger.info({ connector: c.name, err: String(err) }, "agent connector list failed");
		return { ...base, tools: [], note: "its tools could not be listed right now" };
	}
}

/** Who is calling: the machine's owner, on that machine, for one session. */
export interface ConnectorCaller {
	userId: ObjectId;
	deviceId: string;
	/** The calling session, as the audit row names it. */
	sessionId: string;
	/** The session whose opt-in applies (a subagent's is its root's). */
	rootSessionId: string;
	localAgent: boolean;
}

const callerOf = (ctx: Ctx): ConnectorCaller => ({
	userId: ctx.userId,
	deviceId: ctx.deviceId,
	sessionId: ctx.frame.sessionId,
	rootSessionId: ctx.frame.rootSessionId,
	localAgent: ctx.frame.args?.source === LOCAL_AGENT_SOURCE,
});

export const connectorsFor = (caller: ConnectorCaller) =>
	caller.localAgent
		? localAgentConnectorsNow(caller.userId)
		: connectorsNow(caller.userId, caller.deviceId, caller.rootSessionId);

async function opList(ctx: Ctx) {
	const now = await connectorsFor(callerOf(ctx));
	return {
		// One bad connector does not fail the list: it carries a note instead.
		connectors: await Promise.all(now.cerea.map(listOne)),
		local: now.local,
	};
}

/** What a failed call means for the agent, without the service's own error text. */
function mapFailure(err: unknown, name: string): CallError {
	const message = String(err instanceof Error ? err.message : err).toLowerCase();
	if (/\b(401|403)\b|unauthori[sz]ed|forbidden/.test(message)) {
		return new CallError(
			"forbidden",
			`${name} refused the user's sign-in or key. They need to reconnect it under Resources, Connectors.`
		);
	}
	if (/abort|timed? ?out|timeout|without a response/.test(message)) {
		return new CallError(
			"unavailable",
			`${name} did not answer within ${CONNECTOR_CALL_TIMEOUT_MS / 1000} seconds.`
		);
	}
	return new CallError("unavailable", `${name} could not be reached right now.`);
}

function textOf(response: Awaited<ReturnType<typeof callMcpTool>>): string {
	if (response.inputRequired) {
		return "This tool asked for more input, which an agent cannot give. Try again with different arguments.";
	}
	const parts: string[] = [];
	if (response.text) parts.push(response.text);
	for (const block of response.content ?? []) {
		const type = (block as { type?: unknown } | null)?.type;
		if (typeof type === "string" && type !== "text") parts.push(`[${type} content not shown]`);
	}
	if (parts.length === 0 && response.structured !== undefined) {
		parts.push(JSON.stringify(response.structured));
	}
	const text = parts.join("\n");
	return text.length > MAX_RESULT_CHARS
		? `${safeSlice(text, 0, MAX_RESULT_CHARS)}\n[result cut: ${MAX_RESULT_CHARS} of ${text.length} characters shown]`
		: text;
}

async function opCall(ctx: Ctx) {
	const parsed = connectorCallArgs.safeParse(ctx.frame.args);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw new CallError(
			"invalid",
			`The arguments are not valid (${issue?.path.join(".")}): ${issue?.message}.`
		);
	}
	return callConnector(callerOf(ctx), parsed.data);
}

/**
 * One connector tool call, for either way in: the session's grant (connectors it opted in to,
 * `decide()`'s `agentSession` row), the machine's rate, the connector, the call within its time
 * bound, the text floor and the audit row. Throws `CallError`. `signal` is the caller giving up.
 */
export async function callConnector(
	caller: ConnectorCaller,
	{ connector: key, tool, arguments: args }: z.infer<typeof connectorCallArgs>,
	signal?: AbortSignal
): Promise<{ isError: boolean; text: string }> {
	const now = await connectorsFor(caller);
	const connector = now.cerea.find((c) => c.key === key);
	// The machine already decided (approval); this row only records the grant (ADR 0166 Decision 3).
	const decision = decide(
		"agentSession",
		{ tool: `${connector?.name ?? key}:${tool}` },
		{ policy: "manual" },
		{ approved: connector !== undefined }
	);
	if (!connector || decision.outcome !== "run") {
		throw new CallError(
			"forbidden",
			caller.localAgent
				? "That connector is not switched on for local agents, or is not available to the user right now."
				: "That connector is not switched on for this session, or is not available to the user right now. Use connector_list."
		);
	}
	if (!underRate(caller.deviceId)) {
		throw new CallError("limit", TOO_MANY_CALLS);
	}
	const opened = await connector.open().catch(() => ({ unavailable: "it could not be opened" }));
	if (!("server" in opened)) {
		throw new CallError(
			"forbidden",
			`${connector.name} is not usable: ${opened.unavailable}. The user can fix it under Resources, Connectors.`
		);
	}
	try {
		const listBound = AbortSignal.timeout(20_000);
		const listed = await listMcpServerTools(opened.server, {
			signal: signal ? AbortSignal.any([signal, listBound]) : listBound,
		});
		if (!listed.some((t) => t.name === tool)) {
			throw new CallError(
				"not_found",
				`${connector.name} has no tool called ${tool}. Use connector_list.`
			);
		}
		const response = await callMcpTool(opened.server, tool, args ?? {}, {
			timeoutMs: CONNECTOR_CALL_TIMEOUT_MS,
			signal,
		});
		const isError = response.isError === true || Boolean(response.inputRequired);
		await audit(caller, isError ? "error" : "ok", `${connector.name}: ${tool}`);
		return { isError, text: textOf(response) };
	} catch (err) {
		const failure = err instanceof CallError ? err : mapFailure(err, connector.name);
		await audit(caller, failure.code, `${connector.name}: ${tool}`);
		throw failure;
	}
}

interface Ctx {
	frame: CallFrame;
	deviceId: string;
	userId: ObjectId;
}

/** One row per call: which connector and tool, and the outcome. Never the arguments or the result. */
async function audit(caller: ConnectorCaller, outcome: string, name: string): Promise<void> {
	await recordCodeAuditRow(caller.userId, {
		action: "connector.call",
		deviceId: caller.deviceId,
		sessionId: caller.sessionId,
		origin: caller.localAgent ? "local-agent" : "agent",
		outcome,
		name: (caller.localAgent ? `local agent: ${name}` : name).slice(0, 80),
	});
}

/** Answer one `connector.*` call from the device `deviceId`. Never throws. */
export async function handleConnectorCall(
	deviceId: string,
	frame: CallFrame
): Promise<CallResFrame> {
	const fail = (code: CallErrorCode, message: string): CallResFrame => ({
		type: "callres",
		id: frame.id,
		ok: false,
		error: { code, message },
	});
	let ctx: Ctx;
	try {
		const device = await collections.codeDevices.findOne({ _id: new ObjectId(deviceId) });
		if (!device) return fail("forbidden", "This machine is not known to Cerea.");
		if (device.status !== "paired") {
			return fail("forbidden", "This machine is not paired yet; its owner must confirm it.");
		}
		if (isConnectorsDevice(device)) {
			return fail("forbidden", "A connectors-only machine cannot make this call.");
		}
		const userId = await userIdOfOwner(device.userId);
		if (!userId) return fail("forbidden", "This machine is not known to Cerea.");
		ctx = { frame, deviceId, userId };
	} catch (err) {
		logger.warn({ err: String(err), deviceId }, "connector call: device lookup failed");
		return fail("unavailable", "Cerea could not look this machine up; try again.");
	}
	try {
		const result = frame.op === "connector.list" ? await opList(ctx) : await opCall(ctx);
		return { type: "callres", id: frame.id, ok: true, result };
	} catch (err) {
		if (err instanceof CallError) return fail(err.code, err.message);
		logger.error({ err, deviceId, op: frame.op }, "connector call failed");
		return fail("unavailable", "Cerea could not do that just now; try again.");
	}
}
