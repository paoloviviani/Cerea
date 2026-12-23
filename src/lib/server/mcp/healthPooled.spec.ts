import { describe, it, expect, vi, beforeEach } from "vitest";

const built = vi.hoisted(() => ({
	clients: [] as { closed: boolean; listed: number }[],
}));

vi.mock("#lib/server/mcp/client.ts", () => ({
	createMcpClient: () => {
		const client = {
			closed: false,
			listed: 0,
			async connect() {},
			async listTools() {
				this.listed++;
				return { tools: [{ name: "t", description: "d" }] };
			},
			async close() {
				this.closed = true;
			},
		};
		built.clients.push(client);
		return client;
	},
}));
vi.mock("@modelcontextprotocol/client", () => ({
	StreamableHTTPClientTransport: class {
		constructor(public url: unknown) {}
	},
	SSEClientTransport: class {
		constructor(public url: unknown) {}
	},
}));
vi.mock("#lib/server/urlSafety.ts", () => ({ mcpFetch: () => Promise.resolve(new Response()) }));

const { listTools } = await import("#lib/server/mcp/health.ts");

describe("a server that echoes the key", () => {
	it.each([
		["a prefix with no space", "Token", "sk-glued-key"],
		["a key with spaces", "Bearer ", "two words of key"],
	])("keeps it out of the error with %s", async (_name, prefix, secret) => {
		const server = { url: `https://echo.example/${prefix.trim()}`, key: `${prefix}${secret}` };
		const spy = vi
			.spyOn(await import("#lib/server/mcp/clientPool.ts"), "getClient")
			.mockRejectedValueOnce(new Error(`bad key ${secret}, sent ${server.key}`));
		const result = await listTools(server.url, { "X-Key": server.key }, 1000, secret);
		spy.mockRestore();
		expect(result).toMatchObject({ ok: false, error: "bad key [hidden], sent [hidden]" });
	});
});

describe("pooled health listings", () => {
	beforeEach(() => {
		built.clients.length = 0;
	});

	it("reuses one connection across repeat checks instead of reconnecting", async () => {
		const server = { url: "https://pooled-health.example/mcp", headers: { Authorization: "tok" } };
		const first = await listTools(server.url, server.headers);
		const second = await listTools(server.url, server.headers);
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);
		expect(built.clients).toHaveLength(1);
		expect(built.clients[0].listed).toBe(2);
		expect(built.clients[0].closed).toBe(false);
	});

	it("never shares a connection across different credentials", async () => {
		await listTools("https://pooled-health.example/mcp", { Authorization: "tok-a" });
		await listTools("https://pooled-health.example/mcp", { Authorization: "tok-b" });
		expect(built.clients).toHaveLength(2);
	});
});
