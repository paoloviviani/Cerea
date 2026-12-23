/** Discovery, `me` and the served OpenAPI file, through the real request hook. */
import { API_REVISION } from "#lib/api/v3/version.ts";
import { afterAll, describe, expect, it, vi } from "vitest";
import { discoveryEndpoint } from "#lib/api/v3/discovery.ts";
import { meEndpoint } from "#lib/api/v3/me.ts";
import { buildOpenApi } from "#lib/api/v3/document.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import { collections } from "#lib/server/database.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { issuerFor, signInInfo } from "#lib/server/api/v3/signIn.ts";
import { signIn } from "#lib/server/appSignIn/testSignIn.ts";
import { APP_VERSION } from "#lib/utils/appVersion.ts";
import { GET as discovery } from "../../../../../routes/api/v3/discovery/+server.ts";
import { GET as me } from "../../../../../routes/api/v3/me/+server.ts";
import { GET as openapi } from "../../../../../routes/api/v3/openapi.json/+server.ts";

const origin = vi.hoisted(() => ({ value: "" }));

vi.mock("#lib/server/appConfig.ts", async (importOriginal) => {
	const module = await importOriginal<typeof import("#lib/server/appConfig.ts")>();
	return {
		...module,
		appConfig: new Proxy(module.appConfig, {
			get: (target, key) => (key === "PUBLIC_ORIGIN" ? origin.value : Reflect.get(target, key)),
		}),
	};
});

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
		expect(body.versions).toEqual([{ version: "v3", status: "preview", revision: API_REVISION }]);
		expect(body.apiBasePath).toBe("/api/v3");
		// No sign-in routes yet: nothing for an app to open.
		expect(body.signIn).toEqual({ available: false });
		expect(JSON.stringify(body)).not.toContain(APP_VERSION);
	});
});

describe("sign-in in discovery", () => {
	it("gives the addresses only where apps can sign in", () => {
		expect(signInInfo(false)).toEqual({ available: false });
		expect(signInInfo(true)).toEqual({
			available: true,
			authorize: "/app-sign-in",
			token: "/api/v3/auth/token",
			revoke: "/api/v3/auth/revoke",
		});
	});

	it("names the issuer from PUBLIC_ORIGIN, else from the request", async () => {
		const read = async () => (await (await get(discovery, "/api/v3/discovery", {})).json()).issuer;
		expect(await read()).toBe("http://localhost:5173");
		origin.value = "https://chat.example.org/";
		expect(await read()).toBe("https://chat.example.org");
		expect(issuerFor("http://other.invalid")).toBe("https://chat.example.org");
		origin.value = "";
		expect(issuerFor("http://localhost:5173")).toBe("http://localhost:5173");
	});
});

describe("me", () => {
	it("says until when the sign-in is recent enough, and null once it is not", async () => {
		const { cookie, session } = await createTestUser();
		const until = async () =>
			(await (await get(me, "/api/v3/me", { headers: { cookie } })).json()).recentSignInUntil;
		expect(await until()).toBeNull();
		const at = new Date(Date.now() - 3_600_000);
		await collections.sessions.updateOne({ _id: session._id }, { $set: { authTime: at } });
		expect(await until()).toBe(new Date(at.getTime() + 7 * 24 * 3_600_000).toISOString());
		await collections.sessions.updateOne(
			{ _id: session._id },
			{ $set: { authTime: new Date(Date.now() - 8 * 24 * 3_600_000) } }
		);
		expect(await until()).toBeNull();
	});

	it("says it for an app's sign-in too, by that sign-in's own time", async () => {
		const { user } = await createTestUser();
		const until = async (authTime: Date) => {
			const boundUntil = new Date(Date.now() + 3_600_000);
			const { accessToken } = await signIn(user._id, { boundUntil, authTime });
			const headers = { authorization: `Bearer ${accessToken}` };
			return (await (await get(me, "/api/v3/me", { headers })).json()).recentSignInUntil;
		};
		const at = new Date(Date.now() - 3_600_000);
		expect(await until(at)).toBe(new Date(at.getTime() + 7 * 24 * 3_600_000).toISOString());
		expect(await until(new Date(Date.now() - 8 * 24 * 3_600_000))).toBeNull();
	});

	it("gives the user with an opaque id, the version, the limits and the features", async () => {
		const { user, cookie } = await createTestUser();
		const res = await get(me, "/api/v3/me", { headers: { cookie } });
		expect(res.status).toBe(200);
		const text = await res.text();
		const body = meEndpoint.response.parse(JSON.parse(text));
		expect(body.user?.id).toBe(user._id.toString());
		expect(body.user?.name).toBe(user.name);
		expect(body.version).toBe(APP_VERSION);
		expect(body.client).toEqual({ kind: "web", appName: null, deviceName: null });
		expect(body.limits.maxAttachmentBytes).toBe(30 * 1024 * 1024);
		expect(body.features).toMatchObject({ serverPython: false, serverPreviews: false });
		expect(typeof body.features["knowledge"]).toBe("boolean");
		for (const feature of [
			"deviceDictation",
			"backgroundTasks",
			"toolApprovalAuto",
			"codeExecution",
			"runnableCodeBlocks",
		]) {
			expect(typeof body.features[feature], feature).toBe("boolean");
		}
		expect(body.limits.maxTranscriptionBytes).toBe(25 * 1024 * 1024);
		expect(body.limits.codeRunTimeoutSeconds).toBeGreaterThan(0);
		expect(body.caveat).toBeNull();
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

	it("is revalidated by ETag, answering 304 when unchanged", async () => {
		const first = await get(openapi, "/api/v3/openapi.json", {});
		const etag = first.headers.get("etag") as string;
		expect(etag).toMatch(/^"[\w-]+"$/);
		expect(first.headers.get("cache-control")).toBe("no-cache");
		for (const value of [etag, `"old", W/${etag}`, "*"]) {
			const res = await get(openapi, "/api/v3/openapi.json", {
				headers: { "if-none-match": value },
			});
			expect(res.status).toBe(304);
			expect(res.headers.get("etag")).toBe(etag);
			expect(await res.text()).toBe("");
		}
		const stale = await get(openapi, "/api/v3/openapi.json", {
			headers: { "if-none-match": '"old"' },
		});
		expect(stale.status).toBe(200);
	});

	it("skips the parse only for public entries", () => {
		expect(ENDPOINTS.filter((e) => e.ownResponse && e.access !== "public")).toEqual([]);
	});
});
