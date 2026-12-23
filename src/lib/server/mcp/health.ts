/**
 * Connect to an MCP server and list its tools.
 *
 * Extracted from `src/routes/api/mcp/health/+server.ts`, which had the only
 * copy of the transport dance: try Streamable HTTP, fall back to SSE, and
 * report the *HTTP* error when both fail, because the SSE message is almost
 * always the less informative of the two. Connectors need exactly this and it
 * would otherwise have been written twice.
 *
 * What stayed in the route rather than moving here is everything that is
 * specific to a client-supplied server: the Exa API-key injection, the
 * HuggingFace user-token overlay, and turning a transport error into a
 * sentence for a form. Those run before or after this, not inside it.
 *
 * Note the `authRequired` heuristic is a *string match on an error message*,
 * which is as weak as it looks. It is kept because it is the only signal these
 * transports surface, and it is no longer load-bearing: a connector learns
 * whether it needs OAuth from `discovery.ts`, which reads the protocol's own
 * metadata instead of guessing.
 */

import { getClient, releaseClient, retainClient } from "#lib/server/mcp/clientPool.ts";
import { logger } from "#lib/server/logger.ts";
import { stripAddress } from "#lib/utils/connectorUrl.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

export interface McpToolSummary {
	name: string;
	description?: string;
	inputSchema?: unknown;
}

export type ToolListing =
	| { ok: true; tools: McpToolSummary[]; about?: string }
	| { ok: false; error: string; authRequired: boolean };

/** How long to wait before giving up on somebody else's server. */
const TIMEOUT_MS = 30_000;

function looksLikeAuthFailure(message: string): boolean {
	const lower = message.toLowerCase();
	return (
		lower.includes("unauthorized") ||
		lower.includes("forbidden") ||
		lower.includes("401") ||
		lower.includes("403")
	);
}

/**
 * `secret` is the key as stored: a header value alone does not tell where a prefix ends, when
 * there is no space after it or the key holds one.
 */
function withoutSecrets(
	message: string,
	headers: Record<string, string>,
	secret: string | null | undefined
): string {
	const secrets = Object.values(headers).flatMap((value) => [value, value.split(" ").at(-1) ?? ""]);
	return (
		[...secrets, secret ?? ""]
			.filter((value) => value.length >= 4)
			// The longest first, so that no part of a value is left beside a shorter match.
			.sort((a, b) => b.length - a.length)
			.reduce((text, value) => text.replaceAll(value, "[hidden]"), message)
	);
}

/**
 * Ask a server what it can do.
 *
 * `headers` is whatever the caller has decided to send — for a connector that
 * is the sealed credential, unsealed here and never anywhere near a browser.
 *
 * The listing rides the client pool, so a re-check reuses a warm connection
 * instead of paying a cold handshake every time (a ping covers an idle one,
 * and the sweeper still owns disposal). The pool key carries the full
 * headers, so a credentialed check never borrows another caller's
 * connection. `kind: "health"` keeps these clients apart from chat-time
 * ones, which initialize as a different identity.
 */
export async function listTools(
	url: string,
	headers: Record<string, string> = {},
	/** Give up sooner than the default, for a check somebody is waiting on while adding or saving. */
	timeoutMs: number = TIMEOUT_MS,
	/** The credential inside `headers`, to be kept out of an error text. */
	secret?: string | null
): Promise<ToolListing> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);

	try {
		// Timed in two phases so a slow check can be told apart: a slow
		// acquire is a cold (or dead) connection being (re)made, a slow
		// list is the server itself taking its time. One info line per
		// explicit check — these are user-initiated, not per-turn traffic.
		const acquiredAt = Date.now();
		const client = await getClient(
			{
				name: "health",
				url,
				headers: { Accept: "application/json, text/event-stream", ...headers },
			},
			controller.signal,
			undefined,
			"health"
		);
		const listedAt = Date.now();
		retainClient(client);
		try {
			const response = await client.listTools({}, { signal: controller.signal });
			const tools = (response?.tools ?? []).map((tool) => ({
				name: tool.name,
				description: tool.description,
				inputSchema: tool.inputSchema,
			}));
			logger.info(
				{
					// Without the query string: it may carry a key.
					url: stripAddress(url),
					acquireMs: listedAt - acquiredAt,
					listMs: Date.now() - listedAt,
					count: tools.length,
				},
				"[mcp] health listing"
			);
			// What the server says about itself: its instructions, else its serverInfo description.
			const info = client.getServerVersion?.() as { description?: unknown } | undefined;
			const about = [client.getInstructions?.(), info?.description].find(
				(v): v is string => typeof v === "string" && v.trim().length > 0
			);
			return { ok: true, tools, ...(about ? { about: safeSlice(about.trim(), 0, 2000) } : {}) };
		} finally {
			releaseClient(client);
		}
	} catch (error) {
		// A server may echo what it was sent: the credential must reach neither a log nor the row.
		const message = withoutSecrets(
			error instanceof Error ? error.message : String(error),
			headers,
			secret
		);
		logger.error({ err: message }, "[mcp] pooled health listing failed");
		return {
			ok: false,
			error: message,
			authRequired: looksLikeAuthFailure(message),
		};
	} finally {
		clearTimeout(timeout);
	}
}
