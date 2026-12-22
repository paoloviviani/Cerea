/** Discovery, `me` and the served OpenAPI file, through the real request hook. */
import { afterAll, describe, expect, it } from "vitest";
import { discoveryEndpoint } from "#lib/api/v3/discovery.ts";
import { meEndpoint } from "#lib/api/v3/me.ts";
import { buildOpenApi } from "#lib/api/v3/document.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { APP_VERSION } from "#lib/utils/appVersion.ts";
import { GET as discovery } from "../../../../../routes/api/v3/discovery/+server.ts";
import { GET as me } from "../../../../../routes/api/v3/me/+server.ts";
import { GET as openapi } from "../../../../../routes/api/v3/openapi.json/+server.ts";

afterAll(async () => {
	await cleanupTestData();
});

const get = (handler: typeof me, path: string, extra: Parameters<typeof testRequest>[1] | object) =>
	testRequest(handler, { path, routeId: path as never, ...extra });

describe("discovery", () => {
	it("gives the name, the preview contract and the sign-in paths, and nothing else", async () => {
		const res = await get(discovery, "/api/v3/discovery", {});
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(discoveryEndpoint.response.strict().safeParse(body).success).toBe(true);
		expect(body.versions).toEqual([{ version: "v3", status: "preview", revision: 1 }]);
		expect(body.apiBasePath).toBe("/api/v3");
		expect(body.signIn).toEqual({
			available: false,
			authorize: "/app-sign-in",
			token: "/api/v3/auth/token",
			revoke: "/api/v3/auth/revoke",
		});
		expect(JSON.stringify(body)).not.toContain(APP_VERSION);
	});
});

describe("me", () => {
	it("gives the user without ids, the version, the limits and the features", async () => {
		const { user, cookie } = await createTestUser();
		const res = await get(me, "/api/v3/me", { headers: { cookie } });
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).not.toContain(user._id.toString());
		const body = meEndpoint.response.parse(JSON.parse(text));
		expect(body.user?.name).toBe(user.name);
		expect(body.version).toBe(APP_VERSION);
		expect(body.client).toEqual({ kind: "web", appName: null, deviceName: null });
		expect(body.limits.maxAttachmentBytes).toBe(30 * 1024 * 1024);
		expect(body.features).toMatchObject({ serverPython: false, serverPreviews: false });
		expect(typeof body.features["knowledge"]).toBe("boolean");
	});

	it("names the app when the request is an app sign-in", async () => {
		const { user } = await createTestUser();
		const res = await get(me, "/api/v3/me", {
			locals: {
				sessionId: "app:1",
				user,
				appSignIn: { id: "1", appName: "Notes", deviceName: "Laptop" },
			},
		});
		expect((await res.json()).client).toEqual({
			kind: "app",
			appName: "Notes",
			deviceName: "Laptop",
		});
	});
});

describe("openapi.json", () => {
	it("serves the generated document", async () => {
		const res = await get(openapi, "/api/v3/openapi.json", {});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual(buildOpenApi(ENDPOINTS));
	});
});
