import { beforeEach, describe, expect, it, vi } from "vitest";

const answers = vi.hoisted(() => new Map<string, () => Response>());
const fetched = vi.hoisted(() => [] as string[]);
vi.mock("#lib/server/urlSafety.ts", () => {
	const answer = async (url: string) => {
		fetched.push(url);
		return answers.get(url)?.() ?? new Response("not found", { status: 404 });
	};
	return { mcpFetch: answer, ssrfSafeFetch: answer };
});

import { probe } from "./discovery";

const json =
	(body: unknown, status = 200, headers: Record<string, string> = {}) =>
	() =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json", ...headers },
		});

/** What an MCP server that lets anybody in says to the empty body of the probe. */
const NO_METHOD = json({ jsonrpc: "2.0", id: null, error: { code: -32600 } }, 400);

const AS = {
	issuer: "https://auth.example.com",
	authorization_endpoint: "https://auth.example.com/authorize",
	token_endpoint: "https://auth.example.com/token",
	code_challenge_methods_supported: ["S256"],
};

beforeEach(() => {
	answers.clear();
	fetched.length = 0;
});

describe("probe", () => {
	// Recorded from the live servers on 2026-12-24.
	it("finds the sign-in of a Google server, which challenges only tool calls", async () => {
		answers.set("https://gmailmcp.googleapis.com/mcp/v1", NO_METHOD);
		answers.set(
			"https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1",
			json({
				resource: "https://gmailmcp.googleapis.com/mcp/v1",
				authorization_servers: ["https://accounts.google.com/"],
				scopes_supported: ["https://mail.google.com/"],
			})
		);
		answers.set(
			"https://accounts.google.com/.well-known/oauth-authorization-server",
			json({
				issuer: "https://accounts.google.com",
				authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
				token_endpoint: "https://oauth2.googleapis.com/token",
				code_challenge_methods_supported: ["plain", "S256"],
			})
		);
		expect(await probe("https://gmailmcp.googleapis.com/mcp/v1")).toMatchObject({
			auth: "oauth",
			oauth: {
				issuer: "https://accounts.google.com",
				resource: "https://gmailmcp.googleapis.com/mcp/v1",
				supportsS256: true,
			},
		});
	});

	it("says no sign-in for a Google address that publishes no metadata", async () => {
		answers.set("https://open.googleapis.com/mcp", NO_METHOD);
		expect(await probe("https://open.googleapis.com/mcp")).toEqual({ auth: "none" });
	});

	it("does not take a failed request for a server without a sign-in", async () => {
		answers.set("https://gmailmcp.googleapis.com/mcp/v1", NO_METHOD);
		answers.set(
			"https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1",
			json({}, 503)
		);
		expect(await probe("https://gmailmcp.googleapis.com/mcp/v1")).toMatchObject({
			auth: "unknown",
		});
	});

	it("passes over a document that names no authorization server", async () => {
		answers.set("https://mcp.example.com/mcp", json({}, 401));
		answers.set(
			"https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
			json({ hello: "world" })
		);
		answers.set(
			"https://mcp.example.com/.well-known/oauth-protected-resource",
			json({ authorization_servers: ["https://auth.example.com"] })
		);
		answers.set("https://auth.example.com/.well-known/oauth-authorization-server", json(AS));
		expect(await probe("https://mcp.example.com/mcp")).toMatchObject({ auth: "oauth" });
	});

	it("leaves another server that works without an account alone, metadata or not", async () => {
		answers.set("https://mcp.example.com/mcp", NO_METHOD);
		answers.set(
			"https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
			json({ authorization_servers: ["https://auth.example.com"] })
		);
		expect(await probe("https://mcp.example.com/mcp")).toEqual({ auth: "none" });
		expect(fetched).toEqual(["https://mcp.example.com/mcp"]);
	});

	it("accepts Entra ID, which supports PKCE S256 without listing it", async () => {
		const server = "https://workiq.svc.cloud.microsoft";
		const issuer = "https://login.microsoftonline.com/organizations/v2.0";
		answers.set(
			`${server}/mcp`,
			json({}, 401, {
				"www-authenticate": `Bearer realm="", resource_metadata="${server}/.well-known/oauth-protected-resource/mcp"`,
			})
		);
		answers.set(
			`${server}/.well-known/oauth-protected-resource/mcp`,
			json({ resource: `${server}/mcp`, authorization_servers: [issuer] })
		);
		answers.set(
			`${issuer}/.well-known/openid-configuration`,
			json({
				issuer: "https://login.microsoftonline.com/{tenantid}/v2.0",
				authorization_endpoint:
					"https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize",
				token_endpoint: "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
			})
		);
		expect(await probe(`${server}/mcp`)).toMatchObject({
			auth: "oauth",
			oauth: { issuer, resource: `${server}/mcp`, supportsS256: true },
		});
	});

	it("still refuses any other server that does not list S256", async () => {
		answers.set("https://mcp.example.com/mcp", json({}, 401));
		answers.set(
			"https://mcp.example.com/.well-known/oauth-protected-resource",
			json({ authorization_servers: ["https://auth.example.com"] })
		);
		answers.set(
			"https://auth.example.com/.well-known/oauth-authorization-server",
			json({ ...AS, code_challenge_methods_supported: undefined })
		);
		expect(await probe("https://mcp.example.com/mcp")).toMatchObject({
			auth: "unknown",
			reason: expect.stringContaining("PKCE S256"),
		});
	});

	it("looks for the metadata under the endpoint's path, then at the root", async () => {
		answers.set("https://mcp.example.com/mcp", json({}, 401));
		answers.set(
			"https://mcp.example.com/.well-known/oauth-protected-resource",
			json({ authorization_servers: ["https://auth.example.com"] })
		);
		answers.set("https://auth.example.com/.well-known/oauth-authorization-server", json(AS));
		expect(await probe("https://mcp.example.com/mcp")).toMatchObject({ auth: "oauth" });
		expect(fetched.slice(1, 3)).toEqual([
			"https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
			"https://mcp.example.com/.well-known/oauth-protected-resource",
		]);
	});
});
