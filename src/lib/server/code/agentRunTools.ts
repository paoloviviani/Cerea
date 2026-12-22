/**
 * An agent session as a run of the run tool server (ADR 0166 step 4): the grant is the connectors
 * its user opted the session in to, read again at every list and call, and nothing else. The
 * machine gets a short-lived token with the `tools.token` call (PROTOCOL.md §5) and calls
 * `/api/v2/runs/<id>/mcp` with it; an older galopin keeps `connector.call`. Both go through
 * `callConnector`, so the rate, time bound, result text and audit row are the same.
 */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { isConnectorsDevice } from "#lib/server/code/deviceMode.ts";
import { deviceOwnerKeys, hasOwnerKey, userIdOfOwner } from "#lib/server/identity/personKey.ts";
import { CallError } from "#lib/server/code/machineCallError.ts";
import {
	callConnector,
	connectorCallArgs,
	connectorsFor,
	listOne,
	TOO_MANY_CALLS,
	underRate,
	type ConnectorCaller,
} from "#lib/server/code/machineConnectors.ts";
import { MachineLink } from "#lib/server/code/machines.ts";
import { isSessionAlreadyGone } from "#lib/server/code/sessionRemoval.ts";
import { notInGrantText } from "#lib/server/approval/decide.ts";
import {
	createRunToolServer,
	type RunToolFailureKind,
	type RunToolOutcome,
	type RunToolServer,
	type RunToolSource,
} from "#lib/server/runTools/index.ts";
import { findRunToken, mintRunToken, type CodeRunToken } from "#lib/server/runTools/runToken.ts";
import {
	toolsTokenArgsSchema,
	type CallErrorCode,
	type CallFrame,
	type CallResFrame,
} from "#lib/types/machineProtocol.ts";

/** A connector id (at most 300 characters, escaped) and a tool name (at most 200). */
const MAX_AGENT_TOOL_NAME = 300 * 3 + 1 + 200;

/** A run's tool name: the connector's id with `%` and `/` escaped, `/`, the tool. galopin writes
 * the same (`runToolName`, agent/agenttools_runtools.go). */
export const runToolName = (connector: string, tool: string): string =>
	`${connector.replaceAll("%", "%25").replaceAll("/", "%2F")}/${tool}`;

export function parseRunToolName(name: string): { connector: string; tool: string } | null {
	const at = name.indexOf("/");
	if (at < 1) return null;
	return {
		connector: name.slice(0, at).replaceAll("%2F", "/").replaceAll("%25", "%"),
		tool: name.slice(at + 1),
	};
}

const KIND_OF: Record<CallErrorCode, RunToolFailureKind> = {
	invalid: "refused",
	forbidden: "refused",
	not_found: "refused",
	unsupported: "refused",
	limit: "limit",
	unavailable: "unavailable",
};

function sourceFor(caller: ConnectorCaller): RunToolSource {
	return {
		async list() {
			// A list opens every connector, so it counts in the machine's window like a call.
			if (!underRate(caller.deviceId)) throw new CallError("limit", TOO_MANY_CALLS);
			const now = await connectorsFor(caller);
			const listed = await Promise.all(now.cerea.map(listOne));
			return listed.flatMap((c) =>
				c.tools.map((t) => ({
					name: runToolName(c.id, t.name),
					description: t.description,
					parameters: t.inputSchema,
				}))
			);
		},
		async call(name, args, signal): Promise<RunToolOutcome> {
			const ref = parseRunToolName(name);
			if (!ref) return { ok: false, kind: "refused", error: notInGrantText(name) };
			const parsed = connectorCallArgs.safeParse({ ...ref, arguments: args });
			if (!parsed.success) {
				return { ok: false, kind: "refused", error: "The arguments are not valid." };
			}
			try {
				const result = await callConnector(caller, parsed.data, signal);
				// A tool's own failure is a result (`failed`); a refusal carries its own kind.
				return result.isError
					? { ok: false, kind: "failed", error: result.text }
					: { ok: true, text: result.text };
			} catch (err) {
				if (err instanceof CallError) {
					return { ok: false, kind: KIND_OF[err.code], error: err.message };
				}
				logger.error({ err, deviceId: caller.deviceId }, "run connector call failed");
				return {
					ok: false,
					kind: "unavailable",
					error: "Cerea could not do that just now; try again.",
				};
			}
		},
	};
}

/** The run tool server of an agent session, for one request of the endpoint. */
export function agentSessionRunTools(caller: ConnectorCaller): RunToolServer {
	return createRunToolServer({
		grant: {
			userId: caller.userId.toString(),
			sessionId: caller.sessionId,
			runKind: "agentSession",
			excluded: new Set(),
			// The machine's limits are `callConnector`'s; a run's budget is for one code run.
			limits: {
				maxCalls: Infinity,
				maxWaitMs: Infinity,
				maxResultBytes: Infinity,
				maxRunResultBytes: Infinity,
			},
		},
		source: sourceFor(caller),
		handshake: true,
		maxNameLength: MAX_AGENT_TOOL_NAME,
	});
}

/** The paired coding-agent machine `deviceId`, or why it may not. */
async function agentDevice(deviceId: string) {
	const device = await collections.codeDevices.findOne({ _id: new ObjectId(deviceId) });
	if (!device) return { refusal: "This machine is not known to Cerea." };
	if (device.status !== "paired") {
		return { refusal: "This machine is not paired yet; its owner must confirm it." };
	}
	if (isConnectorsDevice(device)) {
		return { refusal: "A connectors-only machine cannot make this call." };
	}
	return { device };
}

/** Who a run token stands for, checked against the machine as it is now; null refuses. */
export async function runCallerFor(token: string, runId: string): Promise<ConnectorCaller | null> {
	const row: CodeRunToken | null = await findRunToken(token, runId);
	if (!row) return null;
	const { device } = await agentDevice(row.deviceId);
	// The machine and the token may be stored under different keys of one person (ADR 0161).
	if (!device || !hasOwnerKey(await deviceOwnerKeys(device.userId), row.userId)) return null;
	const userId = await userIdOfOwner(row.userId);
	if (!userId) return null;
	return {
		userId,
		deviceId: row.deviceId,
		sessionId: row.sessionId,
		rootSessionId: row.rootSessionId,
		localAgent: false,
	};
}

/**
 * Whether the machine still has the session and its root. Cerea keeps no record of agent sessions
 * (the machine owns them), so it asks: a session archived or deleted there is not found. Any other
 * failure to ask is thrown.
 */
async function sessionsLive(deviceId: string, ids: string[]): Promise<boolean> {
	const link = new MachineLink(deviceId);
	try {
		await Promise.all([...new Set(ids)].map((sessionId) => link.sessionGet({ sessionId })));
		return true;
	} catch (err) {
		if (isSessionAlreadyGone(err)) return false;
		throw err;
	}
}

/** Answer one `tools.token` call from the device `deviceId`. Never throws. */
export async function handleToolsToken(deviceId: string, frame: CallFrame): Promise<CallResFrame> {
	const fail = (code: CallErrorCode, message: string): CallResFrame => ({
		type: "callres",
		id: frame.id,
		ok: false,
		error: { code, message },
	});
	try {
		const { device, refusal } = await agentDevice(deviceId);
		if (!device) return fail("forbidden", refusal);
		if (!device.machine?.capabilities?.runTools) {
			return fail("unsupported", "This machine did not say it can use a run token.");
		}
		const args = toolsTokenArgsSchema.safeParse(frame.args);
		if (!args.success || args.data.sessionId !== frame.sessionId) {
			return fail("invalid", "A token is for the calling session.");
		}
		if (!(await sessionsLive(deviceId, [frame.sessionId, frame.rootSessionId]))) {
			return fail("forbidden", "This session is no longer on this machine.");
		}
		const result = await mintRunToken({
			userId: device.userId,
			deviceId,
			sessionId: frame.sessionId,
			rootSessionId: frame.rootSessionId,
		});
		return { type: "callres", id: frame.id, ok: true, result };
	} catch (err) {
		logger.warn({ err: String(err), deviceId }, "tools.token failed");
		return fail("unavailable", "Cerea could not do that just now; try again.");
	}
}
