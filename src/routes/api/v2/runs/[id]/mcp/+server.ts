/**
 * A run's tools over MCP Streamable HTTP (ADR 0166 step 4), for coding agents' machines. The run
 * token in `Authorization: Bearer` is the only credential (the hooks skip the session for this
 * route, `runTools/hook.ts`); it is never read from the URL. Stateless: each request is checked
 * and served on its own, and answered as JSON.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import type { RequestHandler } from "@sveltejs/kit";
import { agentSessionRunTools, runCallerFor } from "#lib/server/code/agentRunTools.ts";
import { codeAgentsEnabled } from "#lib/server/codeEnabled.ts";

/** A call's arguments are at most 256 KiB on the machine; this leaves room for their JSON escaping. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const refuse = (status: number, message: string, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify({ error: message }), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

/** The body as text, read no further than the cap; null when it is longer. */
async function readCapped(request: Request): Promise<string | null> {
	if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return Buffer.concat(chunks).toString("utf8");
		size += value.byteLength;
		if (size > MAX_BODY_BYTES) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
}

export const POST: RequestHandler = async ({ request, params }) => {
	if (!codeAgentsEnabled()) return refuse(404, "Not found");
	const bearer = /^Bearer ([A-Za-z0-9_-]{1,200})$/.exec(request.headers.get("authorization") ?? "");
	const caller = bearer ? await runCallerFor(bearer[1], params.id ?? "") : null;
	if (!caller) {
		return refuse(401, "This run token is not valid.", { "www-authenticate": "Bearer" });
	}
	let body: unknown;
	try {
		const raw = await readCapped(request);
		if (raw === null) return refuse(413, "The request is too large.");
		body = JSON.parse(raw);
	} catch {
		return refuse(400, "The request could not be read.");
	}

	const run = agentSessionRunTools(caller);
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	});
	transport.onmessage = (message) => {
		void run
			.handle(message, { signal: request.signal })
			.then((response) => (response ? transport.send(response) : undefined))
			.catch(() => undefined);
	};
	await transport.start();
	try {
		return await transport.handleRequest(request, { parsedBody: body });
	} finally {
		await run.close();
	}
};

/** No server-to-client stream and no session to end. */
export const fallback: RequestHandler = () => refuse(405, "Method not allowed", { allow: "POST" });
