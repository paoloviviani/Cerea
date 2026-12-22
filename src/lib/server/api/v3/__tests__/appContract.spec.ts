/**
 * What the OpenAPI document says of the answers an app gets, against the real handlers: the OAuth
 * endpoints, and a bearer request's refusals (ADR 0169, sections 5 and 6).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";
import type { ObjectId } from "mongodb";
import { z } from "zod";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));

const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const database = await import("#lib/server/database.ts");
// Read after it is ready: the binding is assigned late, and destructuring copies it.
const { ready } = database;
await ready;
const { collections } = database;
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { saveGrant } = await import("#lib/server/schedules/grants.ts");
const { acquireLock, releaseLock } = await import("#lib/migrations/lock.ts");
const tokenRoute = await import("../../../../../routes/api/v3/auth/token/+server.ts");
const revokeRoute = await import("../../../../../routes/api/v3/auth/revoke/+server.ts");
const meRoute = await import("../../../../../routes/api/v3/me/+server.ts");
const { RETRY_MS } = await import("#lib/server/appSignIn/store.ts");
const { resetAppSignInLimits } = await import("#lib/server/appSignIn/limits.ts");
const { APP, makeCode, REDIRECT, signIn } = await import("#lib/server/appSignIn/testSignIn.ts");

interface Media {
	content: Record<string, { schema: object }>;
}
interface Operation {
	requestBody: Media;
	responses: Record<string, Media & { description: string; headers?: Record<string, object> }>;
}
const document = JSON.parse(
	readFileSync(
		fileURLToPath(new URL("../../../../../../docs/api/openapi-v3.json", import.meta.url)),
		"utf8"
	)
) as { paths: Record<string, Record<string, Operation>>; components: { schemas: object } };

/** The published schema as a validator that also refuses a field it does not name. */
function published(schema: object) {
	const text = JSON.stringify({ ...schema, $defs: document.components.schemas }).replaceAll(
		"#/components/schemas/",
		"#/$defs/"
	);
	const strict = JSON.parse(text, (_key, value) =>
		value?.type === "object" && value.properties ? { ...value, additionalProperties: false } : value
	);
	return z.fromJSONSchema(strict);
}

/** The answer against what the document says of this operation and status. */
async function check(path: string, method: "get" | "post", response: Response) {
	const described = document.paths[path]?.[method]?.responses[String(response.status)];
	expect(described, `${method} ${path} ${response.status}`).toBeDefined();
	const type = response.headers.get("content-type")?.split(";")[0] ?? "";
	const media = described?.content[type];
	expect(media, `${path} ${response.status} ${type}`).toBeDefined();
	const body = await response.json();
	const result = published(media?.schema ?? {}).safeParse(body);
	expect(result.error?.issues ?? [], JSON.stringify(body)).toEqual([]);
	for (const name of Object.keys(described?.headers ?? {})) {
		expect(response.headers.get(name), name).toBeTruthy();
	}
	return body as Record<string, string>;
}

const TOKEN = "/api/v3/auth/token";
const REVOKE = "/api/v3/auth/revoke";

async function post(handler: RequestHandler, path: typeof TOKEN | typeof REVOKE, form: object) {
	const body = new URLSearchParams(form as Record<string, string>);
	const response = await testRequest(handler, {
		path,
		routeId: path,
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: body.toString(),
	});
	if (response.ok) {
		// What the server took is what the document says to send.
		const media = document.paths[path].post.requestBody.content;
		const schema = media["application/x-www-form-urlencoded"].schema;
		expect(published(schema).safeParse(Object.fromEntries(body)).success).toBe(true);
	}
	return response;
}

const me = (token: string) =>
	testRequest(meRoute.GET, {
		path: "/api/v3/me",
		routeId: "/api/v3/me",
		headers: { authorization: `Bearer ${token}` },
	});

let userId: ObjectId;

beforeAll(async () => {
	await ready;
});
beforeEach(async () => {
	resetAppSignInLimits();
	userId = (await createTestUser()).user._id;
	await saveGrant(userId, {
		access_token: "gateway-access",
		refresh_token: "idp-refresh",
		expires_at: Math.floor(Date.now() / 1000) + 3600,
		claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
	});
});
afterEach(async () => {
	await cleanupTestData();
	await collections.scheduleGrants.deleteMany({});
});

const codeGrant = async () => {
	const { code, verifier } = await makeCode(userId);
	return {
		grant_type: "authorization_code",
		code,
		client_id: APP,
		redirect_uri: REDIRECT,
		code_verifier: verifier,
	};
};

describe("the token and revocation endpoints", () => {
	it("answer both grants and a revocation as published", async () => {
		const first = await check(TOKEN, "post", await post(tokenRoute.POST, TOKEN, await codeGrant()));
		const second = await check(
			TOKEN,
			"post",
			await post(tokenRoute.POST, TOKEN, {
				grant_type: "refresh_token",
				refresh_token: first.refresh_token,
				client_id: APP,
			})
		);
		expect(second.sign_in_id).toBe(first.sign_in_id);
		const revoked = await post(revokeRoute.POST, REVOKE, { token: second.refresh_token });
		expect(await check(REVOKE, "post", revoked)).toEqual({});
	});

	it("refuse as published", async () => {
		const refused: [object, string][] = [
			[{}, "invalid_request"],
			[{ grant_type: "password" }, "unsupported_grant_type"],
			[{ grant_type: "refresh_token", refresh_token: "x", client_id: APP }, "invalid_grant"],
		];
		for (const [form, error] of refused) {
			const response = await post(tokenRoute.POST, TOKEN, form);
			expect((await check(TOKEN, "post", response)).error).toBe(error);
		}
		const none = await post(revokeRoute.POST, REVOKE, {});
		expect((await check(REVOKE, "post", none)).error).toBe("invalid_request");
	});

	it("limit as published, with Retry-After", async () => {
		for (const [handler, path] of [
			[tokenRoute.POST, TOKEN],
			[revokeRoute.POST, REVOKE],
		] as const) {
			let response = await post(handler, path, {});
			for (let i = 0; response.status !== 429 && i < 200; i++) {
				response = await post(handler, path, {});
			}
			expect(response.status).toBe(429);
			await check(path, "post", response);
		}
	});
});

describe("a failing database", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const refreshOf = (token: string) =>
		post(tokenRoute.POST, TOKEN, {
			grant_type: "refresh_token",
			refresh_token: token,
			client_id: APP,
		});

	/** The answer is OAuth's, and asks for a retry while the old token is still taken. */
	async function unavailable(path: typeof TOKEN | typeof REVOKE, response: Response) {
		expect(response.status).toBe(503);
		expect(Number(response.headers.get("retry-after")) * 1000).toBeLessThan(RETRY_MS / 2);
		expect((await check(path, "post", response)).error).toBe("temporarily_unavailable");
	}

	it.each(["before", "after"])(
		"leaves a refresh repeatable when it fails %s the write",
		async (when) => {
			const tokens = await signIn(userId);
			const collection = collections.appSignIns;
			const write = collection.updateOne.bind(collection);
			vi.spyOn(collection, "updateOne").mockImplementationOnce(async (...args) => {
				if (when === "after") await write(...args);
				throw new Error("connection lost");
			});
			await unavailable(TOKEN, await refreshOf(tokens.refreshToken));

			const again = await refreshOf(tokens.refreshToken);
			expect(again.status).toBe(200);
		}
	);

	it("answers a revocation that did not happen the same way", async () => {
		const tokens = await signIn(userId);
		vi.spyOn(collections.appSignIns, "findOne").mockRejectedValueOnce(new Error("down"));
		const revoke = () => post(revokeRoute.POST, REVOKE, { token: tokens.refreshToken });
		await unavailable(REVOKE, await revoke());
		expect((await revoke()).status).toBe(200);
		expect((await me(tokens.accessToken)).status).toBe(401);
	});
});

describe("a bearer request", () => {
	/** A refusal of `me`, its code and challenge among those published. */
	async function refusal(token: string) {
		const response = await me(token);
		const challenge = response.headers.get("www-authenticate");
		const described = document.paths["/api/v3/me"].get.responses[String(response.status)];
		const body = await check("/api/v3/me", "get", response);
		expect(described.description).toContain(body.code);
		return { status: response.status, code: body.code, challenge };
	}

	it("answers me as published", async () => {
		const tokens = await signIn(userId);
		const body = await check("/api/v3/me", "get", await me(tokens.accessToken));
		expect(body).toHaveProperty("user.id", userId.toString());
	});

	it("is refused as published: a bad token, a lost grant, an account that cannot be checked", async () => {
		expect(await refusal("cerea_at_nothing")).toEqual({
			status: 401,
			code: "invalid_token",
			challenge: 'Bearer error="invalid_token"',
		});

		const tokens = await signIn(userId);
		// The cached token has run out and another request holds the refresh.
		await collections.scheduleGrants.updateOne(
			{ userId },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		const key = `schedule.grant.refresh:${userId}`;
		const lock = await acquireLock(key);
		expect(await refusal(tokens.accessToken)).toMatchObject({ status: 503, code: "unavailable" });
		if (lock) await releaseLock(key, lock);

		await collections.scheduleGrants.deleteMany({});
		expect(await refusal(tokens.accessToken)).toEqual({
			status: 401,
			code: "reauth_required",
			challenge: 'Bearer error="insufficient_user_authentication", max_age="0"',
		});
	}, 20_000);
});
