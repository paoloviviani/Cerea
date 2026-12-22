/**
 * Every route file under `/api/v3` is made by `apiRoute`, so none can skip the caller and input
 * checks, and every entry of the registry has its route file and the reverse (ADR 0169).
 */
import { describe, expect, it } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";
import { routeIdOf } from "#lib/api/v3/define.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import { OAUTH_API_ROUTE_IDS } from "../oauthRoutes.ts";
import { apiMethodNotAllowed, apiNotFound, apiRouteEntry } from "../route.ts";

const CATCH_ALL = "/api/v3/[...path]";
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];

const modules = import.meta.glob("/src/routes/api/v3/**/+server.ts", { eager: true }) as Record<
	string,
	Record<string, RequestHandler>
>;
const byId = new Map(
	Object.entries(modules).map(([file, mod]) => [
		file.replace("/src/routes", "").replace("/+server.ts", ""),
		mod,
	])
);

describe("the public API's route files", () => {
	it("has the catch-all that answers unknown paths", () => {
		const mod = byId.get(CATCH_ALL);
		expect(Object.keys(mod ?? {})).toEqual(["fallback"]);
		expect(mod?.fallback).toBe(apiNotFound);
	});

	for (const [id, mod] of byId) {
		if (id === CATCH_ALL || OAUTH_API_ROUTE_IDS.has(id)) continue;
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
			expect(apiRouteEntry(handler), entry.name).toBe(entry);
		}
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
