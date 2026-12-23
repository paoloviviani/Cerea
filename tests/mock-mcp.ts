/**
 * Mock MCP server over Streamable HTTP, exposing an `echo` and an `add` tool. Stateless
 * (`sessionIdGenerator: undefined`) with a fresh transport per request.
 *
 * Reachable only because the app runs with `MCP_ALLOW_INSECURE_URLS=true`, set in
 * `playwright.config.ts`.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
// Raw JSON Schema, not zod: the v2 packages carry their own zod 4 and the app is on zod 3.
import { McpServer, fromJsonSchema } from "@modelcontextprotocol/server";

export const MOCK_MCP_PORT = Number(process.env.MOCK_MCP_PORT ?? 8789);

/** Tool names exposed by this server, for assertions in specs. */
export const MOCK_MCP_TOOLS = ["echo", "add"] as const;

/** One tool invocation, recorded for assertions. */
export interface RecordedToolCall {
	name: string;
	args: Record<string, unknown>;
	at: number;
	/** The credential header's value the call arrived with (set only when `header` is configured). */
	credential?: string;
}

export interface MockMcp {
	/** MCP endpoint to hand to the app, e.g. `http://127.0.0.1:8789/mcp`. */
	url: string;
	origin: string;
	port: number;
	/** Tool calls seen so far. */
	calls(): RecordedToolCall[];
	reset(): void;
	close(): Promise<void>;
}

function buildServer(record: (call: RecordedToolCall) => void, withSlow: boolean): McpServer {
	const server = new McpServer(
		{ name: "mock-mcp", version: "1.0.0" },
		{ capabilities: { tools: {} } }
	);

	server.registerTool(
		"echo",
		{
			description: "Echoes back the text it is given.",
			// Declared read-only: the chat runs it without an approval card (ADR 0147). `add` declares nothing.
			annotations: { readOnlyHint: true },
			inputSchema: fromJsonSchema<{ text: string }>({
				type: "object",
				properties: { text: { type: "string", description: "Text to echo back" } },
				required: ["text"],
			}),
		},
		({ text }) => {
			record({ name: "echo", args: { text }, at: Date.now() });
			return { content: [{ type: "text" as const, text }] };
		}
	);

	server.registerTool(
		"add",
		{
			description: "Adds two numbers and returns the sum.",
			inputSchema: fromJsonSchema<{ a: number; b: number }>({
				type: "object",
				properties: { a: { type: "number" }, b: { type: "number" } },
				required: ["a", "b"],
			}),
		},
		({ a, b }) => {
			record({ name: "add", args: { a, b }, at: Date.now() });
			return { content: [{ type: "text" as const, text: String(a + b) }] };
		}
	);

	// Answers after `ms` milliseconds: a call that is still running while its round's other calls
	// (a code run, an approval) have already been answered (C155).
	if (withSlow)
		server.registerTool(
			"slow",
			{
				description: "Waits the given milliseconds, then returns the text.",
				inputSchema: fromJsonSchema<{ ms: number; text: string }>({
					type: "object",
					properties: { ms: { type: "number" }, text: { type: "string" } },
					required: ["ms", "text"],
				}),
			},
			async ({ ms, text }) => {
				record({ name: "slow", args: { ms, text }, at: Date.now() });
				await new Promise((resolve) => setTimeout(resolve, ms));
				return { content: [{ type: "text" as const, text }] };
			}
		);

	return server;
}

export interface MockMcpOptions {
	/** Also expose the `slow` tool (the e2e stack's server does; unit specs list exactly echo and add). */
	slow?: boolean;
	/**
	 * Guard `/mcp` with a static bearer token, the way an API-key MCP server
	 * does: without `Authorization: Bearer <token>` it answers a bare 401 —
	 * HTML body, no `WWW-Authenticate`, no protected-resource metadata. That is
	 * the shape OAuth discovery cannot see past, and a connector must still work.
	 */
	token?: string;
	/**
	 * Guard `/mcp` with one header that carries each user's own key: a request whose
	 * `<name>` header is not `<prefix><key>` for one of `accepts` gets a bare 401. The
	 * value a tool call arrived with is recorded on the call (`credential`), so a test
	 * can say whose key a call carried.
	 */
	header?: { name: string; prefix?: string; accepts: string[] };
	/**
	 * Guard `/mcp` with OAuth, as its own authorization server: the metadata documents, dynamic
	 * registration, an authorize address that consents at once, and a token endpoint that checks
	 * PKCE. `origin` is what the documents advertise, when a spec reaches this server under
	 * another name.
	 */
	oauth?: { origin?: string };
}

export async function startMockMcp(
	port: number = MOCK_MCP_PORT,
	options: MockMcpOptions = {}
): Promise<MockMcp> {
	const recorded: RecordedToolCall[] = [];
	const record = (call: RecordedToolCall) => {
		recorded.push(call);
	};

	/** code -> PKCE challenge, and the tokens issued. */
	const codes = new Map<string, string>();
	const issued = new Set<string>();

	const reply = (res: ServerResponse, status: number, body: unknown) => {
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};
	const readBody = async (req: IncomingMessage) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		return body;
	};

	/** The authorization server's side. Returns false for any other path. */
	async function oauth(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
		const origin = options.oauth?.origin ?? `http://127.0.0.1:${req.socket.localPort ?? port}`;
		if (url.pathname === "/.well-known/oauth-protected-resource") {
			reply(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
		} else if (url.pathname === "/.well-known/oauth-authorization-server") {
			reply(res, 200, {
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				registration_endpoint: `${origin}/register`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
			});
		} else if (url.pathname === "/register") {
			const metadata = JSON.parse(await readBody(req)) as Record<string, unknown>;
			reply(res, 201, { ...metadata, client_id: "mock-client" });
		} else if (url.pathname === "/authorize") {
			const code = randomUUID();
			codes.set(code, url.searchParams.get("code_challenge") ?? "");
			const back = new URL(url.searchParams.get("redirect_uri") as string);
			back.searchParams.set("code", code);
			back.searchParams.set("state", url.searchParams.get("state") ?? "");
			res.writeHead(302, { location: back.toString() });
			res.end();
		} else if (url.pathname === "/token") {
			const form = new URLSearchParams(await readBody(req));
			const challenge = codes.get(form.get("code") ?? "");
			codes.delete(form.get("code") ?? "");
			const sent = createHash("sha256")
				.update(form.get("code_verifier") ?? "")
				.digest("base64url");
			if (!challenge || sent !== challenge) {
				reply(res, 400, { error: "invalid_grant" });
				return true;
			}
			const token = `mock-access-${randomUUID()}`;
			issued.add(token);
			reply(res, 200, { access_token: token, token_type: "Bearer", expires_in: 3600 });
		} else {
			return false;
		}
		return true;
	}

	const httpServer: Server = createServer((req, res) => {
		void handle(req, res).catch((err) => {
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: String(err) }));
			} else {
				res.end();
			}
		});
	});

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

		// Plain GET so Playwright's `webServer.url` readiness probe has something
		// to poll — the MCP endpoint itself needs POST plus specific Accept headers.
		if (url.pathname === "/health") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, tools: MOCK_MCP_TOOLS }));
			return;
		}

		if (url.pathname === "/__control/calls" && req.method === "GET") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(recorded));
			return;
		}

		if (url.pathname === "/__control/reset" && req.method === "POST") {
			recorded.length = 0;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
			return;
		}

		if (options.oauth && (await oauth(req, res, url))) return;

		if (url.pathname === "/mcp") {
			if (options.oauth && !issued.has(req.headers.authorization?.slice("Bearer ".length) ?? "")) {
				res.writeHead(401, { "content-type": "text/html" });
				res.end("<html><body><h1>401 Unauthorized</h1></body></html>");
				return;
			}
			if (options.token && req.headers.authorization !== `Bearer ${options.token}`) {
				res.writeHead(401, { "content-type": "text/html" });
				res.end("<html><body><h1>401 Unauthorized</h1></body></html>");
				return;
			}
			const guard = options.header;
			let credential: string | undefined;
			if (guard) {
				const sent = req.headers[guard.name.toLowerCase()];
				credential = Array.isArray(sent) ? sent[0] : sent;
				const allowed = guard.accepts.map((key) => `${guard.prefix ?? ""}${key}`);
				if (!credential || !allowed.includes(credential)) {
					res.writeHead(401, { "content-type": "text/html" });
					res.end("<html><body><h1>401 Unauthorized</h1></body></html>");
					return;
				}
			}
			// Stateless: a fresh server + transport per request, torn down after.
			const server = buildServer(
				(call) => record(credential ? { ...call, credential } : call),
				options.slow === true
			);
			const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
			res.on("close", () => {
				void transport.close();
				void server.close();
			});
			await server.connect(transport);
			await transport.handleRequest(req, res);
			return;
		}

		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "not found", path: url.pathname }));
	}

	await new Promise<void>((resolve) => httpServer.listen(port, "127.0.0.1", resolve));
	const actualPort = (httpServer.address() as AddressInfo).port;
	const origin = `http://127.0.0.1:${actualPort}`;

	return {
		url: `${origin}/mcp`,
		origin,
		port: actualPort,
		calls: () => [...recorded],
		reset: () => {
			recorded.length = 0;
		},
		close: () =>
			new Promise<void>((resolve, reject) => {
				httpServer.close((err) => (err ? reject(err) : resolve()));
				// close() waits for every open connection, and an MCP client's
				// keep-alive (or a streaming GET) never ends on its own: the
				// spec's afterAll hit its 30s hook timeout waiting here on CI.
				httpServer.closeAllConnections();
			}),
	};
}

// ── CLI mode: `node --experimental-strip-types e2e/mock-mcp.ts` ──────────────
const invokedDirectly =
	process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
	startMockMcp(undefined, { slow: true }).then((mock) => {
		console.log(`[mock-mcp] listening on ${mock.url}`);
	});
}
