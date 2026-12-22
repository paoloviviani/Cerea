import { Client, SdkHttpError, isInputRequiredResult } from "@modelcontextprotocol/client";
import type { InputRequests, InputResponses } from "@modelcontextprotocol/client";
import {
	getClient,
	getAttributableClient,
	leaseConnection,
	evictFromPool,
	retainClient,
	releaseClient,
} from "./clientPool";
import type { McpClientKind } from "./client";
import { withElicitationContext, type ElicitationSink } from "./elicitation";
import { isLocalServerUrl } from "./localUrl";
import { forgetLocalEra } from "./localEra";
import { appConfig } from "#lib/server/appConfig.ts";

function isConnectionClosedError(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return message.includes("-32000") || message.toLowerCase().includes("connection closed");
}

// Per the MCP Streamable HTTP spec, a 404 on a request carrying a session ID means the
// session expired and the client MUST start a new session with a new InitializeRequest —
// which is exactly what reconnecting with a fresh client does.
function isSessionExpiredError(err: unknown): boolean {
	return err instanceof SdkHttpError && err.status === 404;
}

export interface McpServerConfig {
	name: string;
	url: string;
	headers?: Record<string, string>;
	/** One sentence on what it is for; optional, in `MCP_SERVERS` entries. */
	description?: string;
	/**
	 * The connector's key (`base:<name>`, `connector:<id>`, a local one) when the server came from
	 * the connector resolver. Absent on a server built by hand. An MCP App page names its connector
	 * by this key.
	 */
	key?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** Time the server may go without responding; waiting on a user does not count. */
export function getMcpToolTimeoutMs(): number {
	const envValue = appConfig.MCP_TOOL_TIMEOUT_MS;
	if (envValue) {
		const parsed = parseInt(envValue, 10);
		if (!isNaN(parsed) && parsed > 0) {
			return parsed;
		}
	}
	return DEFAULT_TIMEOUT_MS;
}

/**
 * What a 2026-era server returns instead of blocking: the questions it needs answered and
 * the opaque state to echo back. Nothing is live once this is returned, so the answer can
 * come from another process, another pod, or another day.
 */
export type McpInputRequired = {
	inputRequests: InputRequests;
	requestState?: string;
};

export type McpToolTextResponse = {
	/** Set when the server wants input before it can finish. Modern era only. */
	inputRequired?: McpInputRequired;
	text: string;
	/**
	 * The server reported the call as failed. MCP returns tool failures as a normal
	 * result with `isError: true` and the failure text in the content blocks, so this
	 * never surfaces as a thrown error — callers must check it explicitly.
	 */
	isError: boolean;
	/** If the server returned structuredContent, include it raw */
	structured?: unknown;
	/** Raw content blocks returned by the server, if any */
	content?: unknown[];
};

export type McpToolProgress = {
	progress: number;
	total?: number;
	message?: string;
};

/** Leak guard only; the deadline below is the real one. */
const ABSOLUTE_CEILING_MS = 6 * 60 * 60_000;

/**
 * Owned here rather than left to the SDK, whose timer only a server-sent progress
 * notification can reset — an elicitation needs to stop the clock while a user thinks.
 */
export function createCallDeadline(timeoutMs: number, outer?: AbortSignal) {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let paused = 0;

	const disarm = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
	};
	const arm = () => {
		if (timer || paused > 0 || controller.signal.aborted) return;
		timer = setTimeout(
			() => controller.abort(`Tool call exceeded ${timeoutMs}ms without a response`),
			timeoutMs
		);
	};

	const onOuterAbort = () => {
		disarm();
		controller.abort(outer?.reason);
	};
	if (outer?.aborted) controller.abort(outer.reason);
	else outer?.addEventListener("abort", onOuterAbort, { once: true });

	arm();

	return {
		signal: controller.signal,
		restart() {
			disarm();
			arm();
		},
		/** Counted: one call can be asked more than one thing before it finishes. */
		pause() {
			paused++;
			disarm();
		},
		resume() {
			paused = Math.max(0, paused - 1);
			arm();
		},
		dispose() {
			disarm();
			outer?.removeEventListener("abort", onOuterAbort);
		},
	};
}

export type McpCallDeadline = ReturnType<typeof createCallDeadline>;

export async function callMcpTool(
	server: McpServerConfig,
	tool: string,
	args: unknown = {},
	{
		timeoutMs = DEFAULT_TIMEOUT_MS,
		signal,
		client,
		onProgress,
		elicitation,
		resume,
		clientKind = "session",
	}: {
		timeoutMs?: number;
		signal?: AbortSignal;
		client?: Client;
		onProgress?: (progress: McpToolProgress) => void;
		/** Omit and any `elicitation/create` on this connection is declined. */
		elicitation?: { sink: ElicitationSink; toolUuid: string };
		/** Identity this connection introduces itself with at initialize. */
		clientKind?: McpClientKind;
		/** Answers to a previous `input_required`, replayed verbatim to continue that call. */
		resume?: { inputResponses: InputResponses; requestState?: string };
	} = {}
): Promise<McpToolTextResponse> {
	const normalizedArgs =
		typeof args === "object" && args !== null && !Array.isArray(args)
			? (args as Record<string, unknown>)
			: undefined;

	// Get a (possibly pooled) client. Cancellation and timeout are enforced per call
	// via the request options below, not on the pooled transport itself. A call that can
	// be interrupted for input needs a connection its prompts can be attributed on, so the
	// preloaded shared client is not reused for one.
	const scoped = elicitation
		? await getAttributableClient(
				server,
				elicitation.sink.conversationId.toString(),
				signal,
				clientKind
			)
		: undefined;
	const isolation = scoped?.isolation;
	let activeClient =
		scoped?.client ?? client ?? (await getClient(server, signal, undefined, clientKind));

	// A legacy local server's prompts carry nothing that names the call they belong to, and
	// every conversation shares its one connection: take it for this conversation first, so
	// the prompt can only be this one's. Before the call's clock starts: waiting is not running.
	const releaseLease =
		elicitation && isLocalServerUrl(server.url) && activeClient.getProtocolEra() === "legacy"
			? await leaseConnection(activeClient, elicitation.sink, signal)
			: undefined;

	const deadline = createCallDeadline(timeoutMs, signal);

	const callToolOptions = {
		signal: deadline.signal,
		timeout: ABSOLUTE_CEILING_MS,
		// Hand an `input_required` back rather than letting the driver block on our
		// handler: a 2026-era prompt is answered out of band, not inside this call.
		allowInputRequired: true,
		// Enable progress tokens so long-running tools keep extending the timeout.
		onprogress: (progress: McpToolProgress) => {
			deadline.restart();
			onProgress?.({
				progress: progress.progress,
				total: progress.total,
				message: progress.message,
			});
		},
	};

	// The connection can be closed at any point during a (potentially long-running) call,
	// e.g. by a proxy idle timeout or a server restart, so retry on a fresh client.
	const maxReconnectAttempts = 2;
	let response;
	try {
		for (let attempt = 0; ; attempt++) {
			// Keep a stable reference for retain/release: `activeClient` is reassigned on retry.
			const currentClient = activeClient;
			retainClient(currentClient);
			deadline.restart();
			const invoke = () =>
				currentClient.callTool(
					{
						name: tool,
						arguments: normalizedArgs,
						...(resume ? { inputResponses: resume.inputResponses } : {}),
						...(resume?.requestState !== undefined ? { requestState: resume.requestState } : {}),
					},
					callToolOptions
				);
			try {
				response = elicitation
					? await withElicitationContext(
							currentClient,
							{
								sink: elicitation.sink,
								server: server.name,
								toolUuid: elicitation.toolUuid,
								deadline,
								signal,
							},
							invoke
						)
					: await invoke();
				break;
			} catch (err) {
				// A call that failed on a local server may mean the era it was connected under was
				// wrong; forget it so the next connection finds it out again.
				if (isLocalServerUrl(server.url)) forgetLocalEra(server.url);
				if (
					attempt >= maxReconnectAttempts ||
					signal?.aborted ||
					// A local server that died mid-call may have done part of what it was asked:
					// the call fails and the next one reopens, never a silent second run.
					isLocalServerUrl(server.url) ||
					!(isConnectionClosedError(err) || isSessionExpiredError(err))
				) {
					throw err;
				}

				// Evict stale client and close it
				const stale = evictFromPool(server, isolation);
				stale?.close?.().catch(() => {});

				// Brief backoff before later retries (the server may be mid-restart)
				if (attempt > 0) {
					await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
				}
				activeClient = await getClient(server, signal, isolation, clientKind);
			} finally {
				releaseClient(currentClient);
			}
		}
	} finally {
		deadline.dispose();
		releaseLease?.();
	}

	if (isInputRequiredResult(response)) {
		return {
			text: "",
			isError: false,
			inputRequired: {
				inputRequests: response.inputRequests ?? {},
				...(response.requestState !== undefined ? { requestState: response.requestState } : {}),
			},
		};
	}

	const parts = Array.isArray(response?.content) ? (response.content as Array<unknown>) : [];
	const textParts = parts
		.filter((part): part is { type: "text"; text: string } => {
			if (typeof part !== "object" || part === null) return false;
			const obj = part as Record<string, unknown>;
			return obj["type"] === "text" && typeof obj["text"] === "string";
		})
		.map((p) => p.text);

	const text = textParts.join("\n");
	const structured = response?.structuredContent;
	const contentBlocks = Array.isArray(response?.content)
		? (response.content as unknown[])
		: undefined;
	const isError = response?.isError === true;
	return { text, isError, structured, content: contentBlocks };
}
