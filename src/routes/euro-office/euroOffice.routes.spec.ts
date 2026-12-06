/**
 * What the Document Server may and may not do to Cerea: read the version a link names, and report
 * saves for it. Everything else (no JWT, a link for another purpose, a key of another version, a
 * result URL elsewhere) is refused and stores nothing.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "$lib/server/database";

// The settings are read at call time from the environment, which the tests set per case.
vi.mock("$lib/server/config", async (importOriginal) => {
	const original = await importOriginal<typeof import("$lib/server/config")>();
	return {
		...original,
		config: new Proxy(original.config, {
			get: (target, key: string) =>
				key.startsWith("CHAT_EURO_OFFICE") ? process.env[key] : Reflect.get(target, key),
		}),
	};
});
import { storeDeliverable } from "$lib/server/execution/deliverables";
import { cleanupTestData } from "$lib/server/api/__tests__/testHelpers";
import { signJwt } from "$lib/server/euroOffice/jwt";
import { documentKey, mintLink } from "$lib/server/euroOffice/tokens";
import { GET as fileRoute } from "./file/[token]/+server";
import { POST as callbackRoute } from "./callback/[token]/+server";

const SECRET = "t".repeat(48);
const ENV = {
	CHAT_EURO_OFFICE_URL: "https://office.test/ds",
	CHAT_EURO_OFFICE_JWT_SECRET: SECRET,
	CHAT_EURO_OFFICE_INTERNAL_URL: "http://ds.internal",
	CHAT_EURO_OFFICE_CALLBACK_URL: "http://chat:3000/chat",
};
const saved: Record<string, string | undefined> = {};
const zip = (extra: string) => Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from(extra)]);

let conversationId: ObjectId;
let sha: string;
let scope: { cid: string; name: string; sha: string; mid: string };

beforeAll(async () => {
	await ready;
});
beforeEach(async () => {
	for (const [k, v] of Object.entries(ENV)) {
		saved[k] = process.env[k];
		process.env[k] = v;
	}
	conversationId = new ObjectId();
	const stored = await storeDeliverable({
		conversationId,
		name: "a.docx",
		mime: "application/octet-stream",
		bytes: zip("original"),
	});
	if (!stored.ok) throw new Error("store failed");
	sha = stored.ref.sha256;
	scope = { cid: conversationId.toString(), name: "a.docx", sha, mid: "m1" };
});
afterEach(async () => {
	vi.unstubAllGlobals();
	for (const k of Object.keys(ENV)) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	await collections.codeExecutionOutputs.deleteMany({});
	await collections.codeRunFiles.deleteMany({});
});
afterAll(async () => {
	await cleanupTestData();
});

async function status(fn: () => Response | Promise<Response>): Promise<number> {
	try {
		return (await fn()).status;
	} catch (err) {
		return (err as { status?: number }).status ?? 500;
	}
}

describe("file route", () => {
	it("serves the exact version to the server only", async () => {
		const token = await mintLink("eo-file", scope);
		const jwt = await signJwt({ any: "thing" }, SECRET);
		const ok = await fileRoute({
			params: { token },
			request: new Request("http://x/", { headers: { authorization: `Bearer ${jwt}` } }),
		} as never);
		expect(ok.status).toBe(200);
		expect(Buffer.from(await ok.arrayBuffer()).equals(zip("original"))).toBe(true);

		const noJwt = () =>
			fileRoute({ params: { token }, request: new Request("http://x/") } as never);
		expect(await status(noJwt)).toBe(404);
		const wrongJwt = await signJwt({}, "w".repeat(48));
		expect(
			await status(() =>
				fileRoute({
					params: { token },
					request: new Request("http://x/", { headers: { authorization: `Bearer ${wrongJwt}` } }),
				} as never)
			)
		).toBe(404);
		const callbackLink = await mintLink("eo-callback", scope);
		expect(
			await status(() =>
				fileRoute({
					params: { token: callbackLink },
					request: new Request("http://x/", { headers: { authorization: `Bearer ${jwt}` } }),
				} as never)
			)
		).toBe(404);
	});

	it("refuses a link for a version the conversation does not have", async () => {
		const token = await mintLink("eo-file", { ...scope, sha: "0".repeat(64) });
		const jwt = await signJwt({}, SECRET);
		expect(
			await status(() =>
				fileRoute({
					params: { token },
					request: new Request("http://x/", { headers: { authorization: `Bearer ${jwt}` } }),
				} as never)
			)
		).toBe(404);
	});
});

describe("callback route", () => {
	async function call(body: Record<string, unknown>, options?: { sign?: boolean; link?: string }) {
		const link = options?.link ?? (await mintLink("eo-callback", scope));
		const signed = options?.sign === false ? body : { ...body, token: await signJwt(body, SECRET) };
		const res = await callbackRoute({
			params: { token: link },
			request: new Request("http://x/", { method: "POST", body: JSON.stringify(signed) }),
		} as never);
		return { status: res.status, body: (await res.json()) as { error: number } };
	}
	const rows = () => collections.codeExecutionOutputs.countDocuments({ conversationId });

	it("stores a closed-with-changes result as a new version derived from the opened one", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				expect(url).toBe("http://ds.internal/cache/out.docx");
				return new Response(new Uint8Array(zip("edited")));
			})
		);
		const out = await call({
			key: documentKey(scope),
			status: 2,
			url: "https://office.test/ds/cache/out.docx",
		});
		expect(out.body.error).toBe(0);
		expect(await rows()).toBe(2);
		const saved = await collections.codeExecutionOutputs.findOne({
			conversationId,
			derivedFromSha256: sha,
		});
		expect(saved?.tool).toBe("euro_office");
		expect(await collections.codeRunFiles.countDocuments({ conversationId })).toBe(1);
	});

	it("ignores no-change and connect reports, and logs failures without storing", async () => {
		for (const status of [1, 4, 3, 7]) {
			expect((await call({ key: documentKey(scope), status })).body.error).toBe(0);
		}
		expect(await rows()).toBe(1);
	});

	it("refuses an unsigned body, a key of another version and a link of another purpose", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const url = "https://office.test/ds/cache/out.docx";
		expect((await call({ key: documentKey(scope), status: 2, url }, { sign: false })).status).toBe(
			403
		);
		expect(
			(await call({ key: documentKey({ ...scope, sha: "1".repeat(64) }), status: 2, url })).status
		).toBe(403);
		const fileLink = await mintLink("eo-file", scope);
		expect(
			(await call({ key: documentKey(scope), status: 2, url }, { link: fileLink })).status
		).toBe(403);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(await rows()).toBe(1);
	});

	it("will not fetch a result from anywhere but the configured server", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const out = await call({
			key: documentKey(scope),
			status: 2,
			url: "http://169.254.169.254/latest/meta-data/",
		});
		expect(out.body.error).toBe(1);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("will not store something that is not an Office file", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("<html>nope</html>"))
		);
		const out = await call({
			key: documentKey(scope),
			status: 6,
			url: "https://office.test/ds/cache/out.docx",
		});
		expect(out.body.error).toBe(1);
		expect(await rows()).toBe(1);
	});
});
