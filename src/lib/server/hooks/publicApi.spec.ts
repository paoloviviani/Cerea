/** What the request hook itself answers for `/api/v3` (ADR 0169), with a sign-in configured. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";

const fault = vi.hoisted(() => ({ mode: "none" as "none" | "gateway" | "throw" }));

vi.mock("#lib/server/auth.ts", async (importOriginal) => {
	const auth = await importOriginal<typeof import("#lib/server/auth.ts")>();
	return {
		...auth,
		loginEnabled: true,
		authenticateRequest: async (...args: Parameters<typeof auth.authenticateRequest>) => {
			if (fault.mode === "throw") throw new Error("a private detail");
			const result = await auth.authenticateRequest(...args);
			return fault.mode === "gateway" ? { ...result, gatewayUnavailable: true } : result;
		},
	};
});

const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");

const handler: RequestHandler = async () =>
	new Response("{}", { headers: { "content-type": "application/json" } });

const request = (
	path: string,
	options: { method?: string; headers?: Record<string, string>; body?: string; routeId?: string }
) =>
	testRequest(handler, {
		path,
		...options,
		routeId: (options.routeId ?? path) as RequestEvent["route"]["id"],
	});

const json = { "content-type": "application/json" };

afterEach(() => {
	fault.mode = "none";
});

async function problem(res: Response, status: number, code: string) {
	expect(res.status).toBe(status);
	expect(res.headers.get("content-type")).toBe("application/problem+json");
	expect(await res.json()).toMatchObject({ status, code, requestId: expect.any(String) });
}

describe("the hook's own answers under /api/v3", () => {
	it("refuses a signed-out caller as a problem", async () => {
		await problem(await request("/api/v3/me", {}), 401, "unauthenticated");
		await problem(
			await request("/api/v3/nothing", { routeId: "/api/v3/[...path]" }),
			401,
			"unauthenticated"
		);
	});

	it("lets a signed-out caller read a public entry", async () => {
		expect((await request("/api/v3/discovery", {})).status).toBe(200);
	});

	it("answers an unreachable gateway with 503 and Retry-After", async () => {
		fault.mode = "gateway";
		const res = await request("/api/v3/me", {});
		expect(res.headers.get("retry-after")).toBe("60");
		await problem(res, 503, "gateway_unavailable");
	});

	it("answers body size, content type and origin refusals as problems", async () => {
		await problem(
			await request("/api/v3/me", {
				method: "POST",
				headers: { ...json, "content-length": String(20 * 1024 * 1024) },
				body: "{}",
			}),
			413,
			"body_too_large"
		);
		await problem(
			await request("/api/v3/me", {
				method: "POST",
				headers: { "content-type": "text/csv", "content-length": "1" },
				body: "a",
			}),
			415,
			"unsupported_media_type"
		);
		await problem(
			await request("/api/v3/me", {
				method: "POST",
				headers: { "content-type": "text/plain", origin: "https://other.invalid" },
				body: "a",
			}),
			403,
			"forbidden_origin"
		);
	});

	it.each(["POST", "PUT", "PATCH", "DELETE"])(
		"refuses a %s without a body that names another origin",
		async (method) => {
			const routeId = "/api/v3/tasks/[id]/cancel";
			const send = (headers: Record<string, string>) =>
				request("/api/v3/tasks/1/cancel", { method, headers, routeId });
			for (const origin of ["https://other.invalid", "null"]) {
				await problem(await send({ origin }), 403, "forbidden_origin");
			}
			// Its own origin, or none, goes on to the sign-in check.
			await problem(await send({ origin: "http://localhost:5173" }), 401, "unauthenticated");
			await problem(await send({}), 401, "unauthenticated");
		}
	);

	it("lets a read name another origin", async () => {
		const res = await request("/api/v3/discovery", {
			headers: { origin: "https://other.invalid" },
		});
		expect(res.status).toBe(200);
	});

	it("does not leak an unexpected failure in the hook", async () => {
		fault.mode = "throw";
		const res = await request("/api/v3/discovery", {});
		expect(res.status).toBe(500);
		expect(await res.text()).not.toContain("private detail");
		await expect(request("/api/v2/public-config", {})).rejects.toThrow("private detail");
	});

	it("grants no cross-origin permission, localhost and encoded paths included", async () => {
		const headers = { origin: "http://localhost:3000" };
		for (const [path, routeId] of [
			["/api/v3/discovery", "/api/v3/discovery"],
			["/api/%763/discovery", "/api/v3/discovery"],
		]) {
			const res = await request(path, { headers, routeId });
			expect(res.status).toBe(200);
			expect(res.headers.get("access-control-allow-origin")).toBeNull();
		}
		const other = await request("/api/v2/public-config", { headers });
		expect(other.headers.get("access-control-allow-origin")).toBe("*");
	});

	it("leaves other paths' errors as they were", async () => {
		const res = await request("/api/v2/custom-models", {});
		expect(res.status).toBe(401);
		expect(res.headers.get("content-type")).toBe("application/json");
		expect(await res.json()).toHaveProperty("error");
	});
});
