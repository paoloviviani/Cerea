/**
 * One run tool server per run (ADR 0166). It serves MCP `tools/list` and `tools/call` for the run
 * its grant names, and nothing else: a run is offered no resource, prompt or sampling surface.
 *
 * A call takes the same steps whatever the way in:
 *
 * 1. the run's limits (calls, bytes, time spent waiting); a call the grant refuses is counted too;
 * 2. the grant: a tool the run is not offered, or may not call, is refused here;
 * 3. the existing invocation path through the run's `source`, where `decide()` (ADR 0154) is asked
 *    (with the run kind `executeToolCalls` names for the run; the grant records the same kind, it
 *    does not pass it) and the resolver, blocker, untrusted-data fence, audit, metering and
 *    transcript all run as they do for the model's own calls.
 *
 * The server holds no credential and opens no port. How a message reaches it is the caller's:
 * `handle` takes one JSON-RPC message (code mode reads it from a file, `toolBridge.ts`); the agent
 * machines' HTTP endpoint (`routes/api/v2/runs/[id]/mcp`) feeds the same method.
 */
import {
	Server,
	type CallToolResult,
	type JSONRPCMessage,
	type JSONRPCResponse,
	type Transport,
} from "@modelcontextprotocol/server";
import { grantCovers, type RunGrant } from "./grant.ts";
import { withRunBudget } from "./budget.ts";
import { encodeOutcome, encodeTool } from "./codec.ts";
import type { RunToolOutcome, RunToolSource } from "./outcome.ts";

/** A large result handed out by reference instead of inline (ADR 0152's tickets, ADR 0166 Decision 4). */
export interface OffloadedResult {
	uri: string;
	size: number;
	mimeType?: string;
	name?: string;
}

export interface RunToolServerOptions {
	grant: RunGrant;
	source: RunToolSource;
	/** A networked client opens with `initialize` (and may `ping`): answer them. Code mode's file
	 * relay sends neither and stays on `tools/*` alone. */
	handshake?: boolean;
	/** The longest tool name a call may carry. Default `MAX_NAME_LENGTH`. */
	maxNameLength?: number;
	/**
	 * Where a result over `inlineBytes` goes: `offload` stores it and returns what to link to. Absent
	 * (code mode, which has a per-call cap and a `str` floor): every result is inline.
	 */
	results?: {
		inlineBytes: number;
		offload(text: string, call: { tool: string }): Promise<OffloadedResult>;
	};
}

export interface RunToolServer {
	readonly grant: RunGrant;
	/** Answers one JSON-RPC request. Never rejects: a failure is an error response or an `isError` result. */
	handle(message: unknown, options?: { signal?: AbortSignal }): Promise<JSONRPCResponse | null>;
	/**
	 * The run is over: calls still waiting are aborted, and later messages are refused. A way in that
	 * ends before the run (a relay that restarts) aborts its own calls with the `signal` it passes to `handle`.
	 */
	close(): Promise<void>;
}

/** How long `close` lets a waiting call answer on its own once the run is aborted. */
const CLOSE_GRACE_MS = 2_000;
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const INVALID_PARAMS = -32602;
/** The longest tool name a call may carry (as before MCP). */
export const MAX_NAME_LENGTH = 200;

function errorResponse(id: unknown, code: number, message: string): JSONRPCResponse {
	return {
		jsonrpc: "2.0",
		id: typeof id === "number" || typeof id === "string" ? id : null,
		error: { code, message },
	} as unknown as JSONRPCResponse;
}

export function createRunToolServer(options: RunToolServerOptions): RunToolServer {
	const { grant } = options;
	const maxName = options.maxNameLength ?? MAX_NAME_LENGTH;
	const served = new Set([
		"tools/list",
		"tools/call",
		...(options.handshake ? ["initialize", "ping"] : []),
	]);
	const abort = new AbortController();
	// The budget wraps the grant check, so a call the grant refuses still counts toward the run's calls.
	const source = withRunBudget(
		{
			list: (signal) => options.source.list(signal),
			call: async (name, args, signal): Promise<RunToolOutcome> =>
				grantCovers(grant, name)
					? options.source.call(name, args, signal)
					: { ok: false, kind: "refused", error: refusal(name) },
		},
		grant.limits
	);
	const refusal = grant.refusal ?? ((name: string) => `${name} is not a tool this run is offered.`);

	const server = new Server(
		{ name: "cerea-run-tools", version: "1" },
		{ capabilities: { tools: {} } }
	);

	const signals = new Map<number | string, AbortSignal>();
	const signalOf = (id: number | string): AbortSignal => {
		const own = signals.get(id);
		return own ? AbortSignal.any([abort.signal, own]) : abort.signal;
	};

	server.setRequestHandler("tools/list", async (_request, ctx) => {
		const views = await options.source.list(signalOf(ctx.mcpReq.id));
		return { tools: views.filter((v) => grantCovers(grant, v.name)).map(encodeTool) };
	});

	server.setRequestHandler("tools/call", async (request, ctx): Promise<CallToolResult> => {
		const { name } = request.params;
		const args = request.params.arguments ?? {};
		let outcome: RunToolOutcome;
		try {
			outcome = await source.call(name, args, signalOf(ctx.mcpReq.id));
		} catch (err) {
			outcome = {
				ok: false,
				kind: "failed",
				error: err instanceof Error ? err.message : "the call failed",
			};
		}
		const inline = options.results;
		if (outcome.ok && inline && Buffer.byteLength(outcome.text, "utf8") > inline.inlineBytes) {
			try {
				const ref = await inline.offload(outcome.text, { tool: name });
				// The text is not inline, so neither is its structured form: only the link is returned.
				const { structuredContent: _dropped, ...rest } = encodeOutcome(outcome);
				void _dropped;
				return {
					...rest,
					content: [
						{
							type: "resource_link",
							uri: ref.uri,
							name: ref.name ?? name,
							...(ref.mimeType ? { mimeType: ref.mimeType } : {}),
							size: ref.size,
						},
					],
				} as CallToolResult;
			} catch {
				outcome = { ok: false, kind: "failed", error: "the result could not be stored for you" };
			}
		}
		return encodeOutcome(outcome);
	});

	// One in-process transport: a message goes in through `onmessage`, and the answer to a request
	// comes out of `send`, matched by id.
	const waiting = new Map<number | string, (response: JSONRPCResponse) => void>();
	const transport: Transport = {
		async start() {},
		async close() {},
		async send(message: JSONRPCMessage) {
			const id = (message as { id?: number | string }).id;
			if (id === undefined) return;
			waiting.get(id)?.(message as JSONRPCResponse);
		},
	};
	const connected = server.connect(transport);
	let closed = false;
	const pendingAnswers = new Set<Promise<JSONRPCResponse>>();

	return {
		grant,
		async handle(message, handleOptions) {
			if (closed) return errorResponse(null, INVALID_REQUEST, "the run has ended");
			const m = message as { jsonrpc?: unknown; id?: unknown; method?: unknown } | null;
			if (typeof m !== "object" || m === null) {
				return errorResponse(null, PARSE_ERROR, "the request could not be read");
			}
			if (m.jsonrpc !== "2.0" || typeof m.method !== "string") {
				return errorResponse(m.id, INVALID_REQUEST, "the request is not a JSON-RPC request");
			}
			// Notifications (no id) get no answer: a method a run is not served is dropped silently, and
			// `tools/list` or `tools/call` without an id is an error, never run. The relay writes its own
			// answer file for a notification so the caller is not left waiting.
			if (!served.has(m.method)) {
				if (m.id === undefined) return null;
				return errorResponse(m.id, -32601, `${m.method} is not served for a run`);
			}
			if (typeof m.id !== "number" && typeof m.id !== "string") {
				return errorResponse(null, INVALID_REQUEST, "the request has no id");
			}
			if (m.method === "tools/call") {
				const params = (m as { params?: unknown }).params as
					{ name?: unknown; arguments?: unknown } | null | undefined;
				const name = params && typeof params === "object" ? params.name : undefined;
				if (typeof name !== "string" || name.length === 0 || name.length > maxName) {
					return errorResponse(
						m.id,
						INVALID_PARAMS,
						`a tool call needs a name of 1 to ${maxName} characters`
					);
				}
				const args = params?.arguments;
				if (
					args !== undefined &&
					(typeof args !== "object" || args === null || Array.isArray(args))
				) {
					return errorResponse(m.id, INVALID_PARAMS, "a tool call's arguments must be an object");
				}
			}
			await connected;
			const id = m.id;
			// Answers are matched by id, so an id already waiting would take the other's answer and leave
			// that call for ever pending. Refuse it; the relay gives each request its own id.
			if (waiting.has(id)) {
				return errorResponse(id, INVALID_REQUEST, "a request with this id is already waiting");
			}
			const answered = new Promise<JSONRPCResponse>((resolve) => waiting.set(id, resolve));
			pendingAnswers.add(answered);
			if (handleOptions?.signal) signals.set(id, handleOptions.signal);
			transport.onmessage?.(message as JSONRPCMessage);
			try {
				return await answered;
			} finally {
				waiting.delete(id);
				signals.delete(id);
				pendingAnswers.delete(answered);
			}
		},
		async close() {
			closed = true;
			abort.abort();
			// A call that was waiting sees the abort and answers as its source does (declined, the run
			// ended); one that does not within a moment is answered here, so nobody waits for ever.
			let timer: ReturnType<typeof setTimeout> | undefined;
			const grace = new Promise<void>((r) => (timer = setTimeout(r, CLOSE_GRACE_MS)));
			await Promise.race([Promise.allSettled([...pendingAnswers]), grace]);
			clearTimeout(timer);
			for (const [id, resolve] of waiting) {
				resolve(errorResponse(id, INVALID_REQUEST, "the run ended"));
			}
			waiting.clear();
			await server.close().catch(() => undefined);
		},
	};
}
