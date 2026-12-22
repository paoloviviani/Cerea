/**
 * The login wall (`hooks/handle.ts`) is deny-by-default: with a sign-in
 * configured, a signed-out request is refused unless its route is on
 * `SIGNED_OUT_GET_ROUTES` (reads) or is one of the wall's named exemptions.
 *
 * This is the spec that must FAIL when a route is added without being thought
 * about. It walks the real route tree and, for every route that answers GET,
 * sends a signed-out request through the real hook with a stub handler behind
 * it: a route that is not on the allow-list must be refused (401, or a redirect
 * to sign-in for a page) and the stub must never run. It also fails on an
 * allow-list entry that names no route, so the list cannot rot.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";

type RouteId = RequestEvent["route"]["id"];

vi.mock("#lib/server/auth.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
	// The real one runs OIDC discovery over the network; what matters here is
	// only that the wall sent the page to sign-in instead of to its handler.
	triggerOauthFlow: async () =>
		new Response(null, { status: 302, headers: { location: "https://idp.invalid/authorize" } }),
}));

const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { SIGNED_OUT_API_WRITES, SIGNED_OUT_GET_ROUTES } = await import("./handle");
const database = await import("#lib/server/database.ts");
const { ready } = database;
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");

const ROUTES_DIR = fileURLToPath(new URL("../../../routes", import.meta.url));

/**
 * Routes the wall lets through for every method because they authenticate
 * themselves (or sign a person in or out), so they are not on the GET list.
 */
const WALL_EXEMPT: Record<string, string> = {
	"/login": "starts the sign-in",
	"/login/callback": "finishes the sign-in",
	"/logout": "ends the session; refusing it would refuse the clean-up",
	"/admin/stats/compute": "machine endpoint, static bearer secret checked in the hook",
	"/internal/erasure": "gateway service call, static bearer checked by the route",
	"/internal/erasure/preview": "gateway service call, static bearer checked by the route",
	"/api/v2/code/cloud/enrol":
		"a cloud environment's one-time code exchange (ADR 0130); the code in the body is the credential",
	"/api/v2/code/cloud/token":
		"a cloud environment's refresh grant (ADR 0130); the environment's credential in the body",
	"/api/v2/code/cloud/revoke": "a cloud environment revoking its own credential (ADR 0130)",
	"/euro-office/file/[token]":
		"the Office editor server fetching a file version: a signed link plus its own JWT, answered before any session (euroOffice/hook.ts)",
	"/api/v2/runs/[id]/mcp":
		"a coding agent's machine calling its session's connectors with a run token in a header, answered before any session (runTools/hook.ts, ADR 0166)",
	"/api/v2/transfer/blob":
		"a machine downloading a blob with a transfer ticket in a header, answered before any session (transfer/hook.ts, ADR 0152)",
	"/api/v2/transfer/files/[[id]]":
		"a machine's resumable upload with a transfer ticket in a header, answered before any session (transfer/hook.ts, ADR 0152)",
	"/euro-office/callback/[token]":
		"the Office editor server reporting a save: a signed link plus its own JWT, answered before any session (euroOffice/hook.ts)",
};

interface DiscoveredRoute {
	id: string;
	path: string;
}

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) walk(full, out);
		else out.push(full);
	}
	return out;
}

/** Every route id that answers GET: a +page.* file, or a +server.ts exporting GET. */
function discoverGetRoutes(): DiscoveredRoute[] {
	const ids = new Set<string>();
	for (const file of walk(ROUTES_DIR)) {
		const name = file.split(sep).pop() ?? "";
		const isPage = /^\+page(\.server)?\.ts$|^\+page\.svelte$/.test(name);
		const isGetServer =
			name === "+server.ts" &&
			/export\s+(?:const|async\s+function|function)\s+GET\b|export\s*\{[^}]*\bGET\b/.test(
				readFileSync(file, "utf8")
			);
		if (!isPage && !isGetServer) continue;
		const segments = relative(ROUTES_DIR, join(file, ".."))
			.split(sep)
			.filter((s) => s && !/^\(.*\)$/.test(s));
		ids.add("/" + segments.join("/"));
	}
	return [...ids].sort().map((id) => ({
		id,
		path: id.replace(/\[\.\.\.[^\]]+\]/g, "a/b").replace(/\[[^\]]+\]/g, "x1"),
	}));
}

const routes = discoverGetRoutes();

function stub(calls: string[]): RequestHandler {
	return async ({ url }) => {
		calls.push(url.pathname);
		return new Response("handler ran", { status: 200 });
	};
}

beforeAll(async () => {
	await ready;
});

afterAll(async () => {
	await cleanupTestData();
});

describe("login wall: route tree", () => {
	it("finds the route tree", () => {
		expect(routes.length).toBeGreaterThan(50);
	});

	it("every allow-list entry names a route that answers GET", () => {
		const ids = new Set(routes.map((r) => r.id));
		const stale = [...SIGNED_OUT_GET_ROUTES.keys()].filter((id) => !ids.has(id));
		expect(stale).toEqual([]);
	});

	it("every allow-list entry carries a reason", () => {
		for (const [id, why] of SIGNED_OUT_GET_ROUTES) expect(why.length, id).toBeGreaterThan(10);
	});

	for (const route of routes) {
		if (route.id in WALL_EXEMPT) continue;
		const allowed = SIGNED_OUT_GET_ROUTES.has(route.id);

		it(`${allowed ? "serves" : "refuses"} signed-out GET ${route.id}`, async () => {
			const calls: string[] = [];
			const res = await testRequest(stub(calls), {
				path: route.path,
				routeId: route.id as RouteId,
				headers: { accept: route.id.startsWith("/api/") ? "*/*" : "text/html" },
			});

			if (allowed) {
				expect(calls).toHaveLength(1);
				expect(res.status).toBe(200);
			} else {
				expect(calls, "the handler must not run").toEqual([]);
				expect([401, 302]).toContain(res.status);
				if (route.id.startsWith("/api/")) {
					expect(res.status).toBe(401);
					expect(res.headers.get("content-type")).toContain(
						route.id.startsWith("/api/v3/") ? "application/problem+json" : "application/json"
					);
				}
			}
		});
	}
});

describe("login wall: other methods and signed-in use", () => {
	it("still refuses a signed-out POST", async () => {
		const calls: string[] = [];
		const res = await testRequest(stub(calls), {
			path: "/api/v2/custom-models",
			routeId: "/api/v2/custom-models",
			method: "POST",
			body: "{}",
			headers: { "content-type": "application/json", "content-length": "2" },
		});
		expect(res.status).toBe(401);
		expect(calls).toEqual([]);
	});

	it("refuses an unmatched path (no route id) rather than serving it", async () => {
		const calls: string[] = [];
		const res = await testRequest(stub(calls), { path: "/api/v2/not-a-route" });
		expect(res.status).toBe(401);
		expect(calls).toEqual([]);
	});

	it("opens the public API to a stranger only where the entry says public", async () => {
		const { ENDPOINTS } = await import("#lib/api/v3/registry.ts");
		const { routeIdOf } = await import("#lib/api/v3/define.ts");
		const v3 = routes.filter((route) => route.id.startsWith("/api/v3/"));
		expect(v3.map((r) => r.id).sort()).toEqual(
			ENDPOINTS.filter((e) => e.method === "GET")
				.map(routeIdOf)
				.sort()
		);
		for (const entry of ENDPOINTS) {
			// The list is of reads: a public write (the OAuth endpoints) is not on it.
			expect(SIGNED_OUT_GET_ROUTES.has(routeIdOf(entry)), entry.name).toBe(
				entry.access === "public" && entry.method === "GET"
			);
		}
	});

	it("lets a stranger write to the two OAuth routes of the public API and nowhere else", () => {
		expect([...SIGNED_OUT_API_WRITES].sort()).toEqual([
			"POST /api/v3/auth/revoke",
			"POST /api/v3/auth/token",
		]);
	});

	it("lets a signed-in session reach every route the wall refuses to a stranger", async () => {
		const { cookie } = await createTestUser();
		for (const route of routes) {
			if (route.id in WALL_EXEMPT) continue;
			// A different guard (the 7-day stale-session check, stale-guard.spec.ts)
			// answers for this prefix; the test session has no sign-in time.
			if (route.id.startsWith("/api/v2/code/") && route.id !== "/api/v2/code/status") continue;
			const calls: string[] = [];
			const res = await testRequest(stub(calls), {
				path: route.path,
				routeId: route.id as RouteId,
				headers: { cookie },
			});
			expect(res.status, route.id).toBe(200);
			expect(calls, route.id).toHaveLength(1);
		}
		// `collections` is assigned when `ready` settles: read the live binding through the module,
		// not a copy taken at import time (which is undefined when the database is still starting).
		expect(database.collections.sessions).toBeDefined();
	});
});
