/**
 * Every route file under `/api/v3` is made by `apiRoute`, so none can skip the caller and input
 * checks, and every entry of the registry has its route file and the reverse (ADR 0169).
 */
import { describe, expect, it } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";
import { routeIdOf } from "#lib/api/v3/define.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import { isAppOAuthRoute } from "#lib/server/appSignIn/hook.ts";
import { apiMethodNotAllowed, apiNotFound, apiRouteEntry } from "../route.ts";

const CATCH_ALL = "/api/v3/[...path]";
/** Documented only: their handlers are their own. */
const OAUTH_IDS = new Set(ENDPOINTS.filter((entry) => entry.oauth).map(routeIdOf));
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];

// Every route file of the app, not only `src/routes/api/v3`: a `(group)` directory puts a file
// under the same address from elsewhere. Only the public API's are imported.
const files = import.meta.glob(
	"/src/routes/**/+{server,page.server,layout.server}.{ts,js}"
) as Record<string, () => Promise<Record<string, RequestHandler>>>;

/** The address a route file serves, group names left out; null outside the public API. */
function apiFile(file: string) {
	const match = /^\/src\/routes(.*)\/\+([\w.]+)\.[tj]s$/.exec(file);
	if (!match) return null;
	const [, dir, kind] = match;
	const id = dir.replace(/\/\([^/]*\)(?=\/|$)/g, "");
	if (id !== "/api/v3" && !id.startsWith("/api/v3/")) return null;
	return { file, id, kind, grouped: id !== dir };
}

const found = Object.keys(files).flatMap((file) => apiFile(file) ?? []);
const byId = new Map<string, Record<string, RequestHandler>>();
for (const { file, id, kind } of found) {
	if (kind === "server") byId.set(id, await files[file]());
}

describe("the public API's route files", () => {
	it("finds them wherever a group directory puts them", () => {
		expect(apiFile("/src/routes/(app)/api/(x)/v3/me/+server.ts")).toMatchObject({
			id: "/api/v3/me",
			grouped: true,
		});
		expect(apiFile("/src/routes/api/v3/me/+page.server.ts")).toMatchObject({ kind: "page.server" });
		expect(apiFile("/src/routes/api/v2/me/+server.ts")).toBeNull();
	});

	it("has no page or layout code, and no group name, under /api/v3", () => {
		// Pages skip `apiRoute`, and a group name changes `route.id`, which the request hook matches.
		expect(found.filter((f) => f.kind !== "server" || f.grouped).map((f) => f.file)).toEqual([]);
	});

	it("has the catch-all that answers unknown paths", () => {
		const mod = byId.get(CATCH_ALL);
		expect(Object.keys(mod ?? {})).toEqual(["fallback"]);
		expect(mod?.fallback).toBe(apiNotFound);
	});

	for (const [id, mod] of byId) {
		if (id === CATCH_ALL || OAUTH_IDS.has(id)) continue;
		it(`${id} exports only apiRoute handlers of its own entries`, () => {
			const methods = Object.keys(mod).filter((name) => METHODS.includes(name));
			expect(methods.length).toBeGreaterThan(0);
			for (const method of methods) {
				const entry = apiRouteEntry(mod[method]);
				expect(entry, `${method} was not made by apiRoute`).toBeDefined();
				expect(entry && ENDPOINTS.includes(entry), `${method}: entry not registered`).toBe(true);
				expect(entry?.method).toBe(method);
				expect(entry && routeIdOf(entry)).toBe(id);
			}
			expect(mod.fallback).toBe(apiMethodNotAllowed);
			expect(Object.keys(mod).filter((name) => !METHODS.includes(name))).toEqual(["fallback"]);
		});
	}

	it("has a route file for every entry", () => {
		for (const entry of ENDPOINTS) {
			const handler = byId.get(routeIdOf(entry))?.[entry.method];
			expect(handler, entry.name).toBeDefined();
			expect(apiRouteEntry(handler), entry.name).toBe(entry.oauth ? undefined : entry);
		}
	});

	it("serves the OAuth entries with their own POST, which the request hook lets by", () => {
		expect([...OAUTH_IDS].sort()).toEqual(["/api/v3/auth/revoke", "/api/v3/auth/token"]);
		for (const id of OAUTH_IDS) {
			expect(Object.keys(byId.get(id) ?? {})).toEqual(["POST"]);
		}
		for (const id of byId.keys()) expect(isAppOAuthRoute(id), id).toBe(OAUTH_IDS.has(id));
	});

	it("names every operation and path once, with parameters matching the path", () => {
		expect(new Set(ENDPOINTS.map((e) => e.name)).size).toBe(ENDPOINTS.length);
		expect(new Set(ENDPOINTS.map((e) => `${e.method} ${e.path}`)).size).toBe(ENDPOINTS.length);
		for (const entry of ENDPOINTS) {
			const inPath = [...entry.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort();
			expect(Object.keys(entry.params?.shape ?? {}).sort(), entry.name).toEqual(inPath);
		}
	});
});
