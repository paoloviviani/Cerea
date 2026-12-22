/** `POST /api/v3/transcriptions`, through the real request hook. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTranscriptionEndpoint } from "#lib/api/v3/transcriptions.ts";

const state = vi.hoisted(() => ({ allowed: true, heard: vi.fn() }));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	accessTokenFor: async (userId: unknown) => ({
		value: `gw-${String(userId)}`,
		expiresAt: new Date(Date.now() + 3_600_000),
	}),
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));
vi.mock("#lib/server/dictation.ts", async (original) => ({
	...(await original<typeof import("#lib/server/dictation.ts")>()),
	recorderAllowed: () => state.allowed,
}));
vi.mock("#lib/server/transcription.ts", async (original) => ({
	...(await original<typeof import("#lib/server/transcription.ts")>()),
	legacyTranscriptionConfigured: () => false,
	transcribeAudio: state.heard,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const route = await import("../../../../../routes/api/v3/transcriptions/+server.ts");
const web = await import("../../../../../routes/api/transcribe/+server.ts");

const PATH = "/api/v3/transcriptions";
const form = (name = "note.webm", type = "audio/webm;codecs=opus", bytes = 3) => {
	const data = new FormData();
	data.set("file", new File([new Uint8Array(bytes)], name, { type }));
	return data;
};

beforeEach(() => {
	state.allowed = true;
	state.heard.mockReset().mockResolvedValue({ ok: true, text: "hello", model: "whisper" });
});
afterEach(async () => {
	await cleanupTestData();
});

describe("POST /api/v3/transcriptions", () => {
	it("sends the recording as the caller and answers its words", async () => {
		const who = await testCaller();
		const other = await testCaller();
		for (const [caller, call] of [
			[who, who.app],
			[other, other.web],
		] as const) {
			state.heard.mockClear();
			const res = await call(route.POST, PATH, { method: "POST", body: form() });
			if (caller === who) {
				expect(res.status).toBe(200);
				expect(createTranscriptionEndpoint.response.parse(await res.json())).toEqual({
					text: "hello",
				});
				expect(state.heard.mock.calls[0][0]).toMatchObject({
					token: `gw-${who.user._id}`,
					mime: "audio/webm",
					filename: "dictation.webm",
				});
			} else {
				// A web session of this test has no gateway token. Its sign-in is fine.
				expect(res.status).toBe(503);
				expect(res.headers.has("www-authenticate")).toBe(false);
				expect(state.heard).not.toHaveBeenCalled();
			}
		}
	});

	it("reads the type from the name when the part gives none", async () => {
		const who = await testCaller();
		const res = await who.app(route.POST, PATH, {
			method: "POST",
			body: form("memo.m4a", "application/octet-stream"),
		});
		expect(res.status).toBe(200);
		expect(state.heard.mock.calls[0][0]).toMatchObject({ mime: "audio/mp4" });
	});

	it("reads the type from the name when the part has no Content-Type at all", async () => {
		const who = await testCaller();
		const boundary = "raw-boundary";
		const res = await who.app(route.POST, PATH, {
			method: "POST",
			body: new Blob([
				`--${boundary}\r\n`,
				'Content-Disposition: form-data; name="file"; filename="memo.m4a"\r\n\r\n',
				"abc",
				`\r\n--${boundary}--\r\n`,
			]),
			headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
		});
		expect(await res.json()).toEqual({ text: "hello" });
		expect(state.heard.mock.calls[0][0]).toMatchObject({ mime: "audio/mp4" });
	});

	it("bills the account chosen in the settings, on the web's route too", async () => {
		const who = await testCaller();
		await database.collections.settings.insertOne({
			userId: who.user._id,
			billingOrganization: "lab",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await who.app(route.POST, PATH, { method: "POST", body: form() });
		const cookie = await who.web(web.POST as never, "/api/transcribe", {
			method: "POST",
			body: new Blob(["abc"]),
			headers: { "content-type": "audio/webm" },
			locals: { token: "gw-web" },
		});
		expect(cookie.status).toBe(200);
		expect(state.heard.mock.calls.map((call) => call[0].billHeaders)).toEqual([
			{ "x-bill-to": "lab" },
			{ "x-bill-to": "lab" },
		]);
		await database.collections.settings.deleteMany({});
	});

	it("answers an upstream 401 without asking the caller to sign in again", async () => {
		const who = await testCaller();
		state.heard.mockResolvedValue({ ok: false, kind: "refused", status: 401, reason: "No." });
		const res = await who.app(route.POST, PATH, { method: "POST", body: form() });
		expect([res.status, (await res.json()).code]).toEqual([502, "upstream_error"]);
		expect(res.headers.has("www-authenticate")).toBe(false);
	});

	it("limits how many recordings a user sends, before reading them", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const send = async (caller: typeof who) =>
			(await caller.app(route.POST, PATH, { method: "POST", body: form() })).status;
		for (let i = 0; i < 20; i++) expect(await send(who)).toBe(200);
		expect(await send(who)).toBe(429);
		expect(await send(other)).toBe(200);
		expect(state.heard).toHaveBeenCalledTimes(21);
	});

	it("refuses what /api/transcribe refuses", async () => {
		const who = await testCaller();
		const send = (body: unknown, headers?: Record<string, string>) =>
			who.app(route.POST, PATH, { method: "POST", body, headers });
		const code = async (res: Response) => [res.status, (await res.json()).code];

		expect(await code(await send(form("a.aac", "audio/aac")))).toEqual([400, "invalid_request"]);
		expect(await code(await send(form("a.wav", "audio/wav", 25 * 1024 * 1024 + 1)))).toEqual([
			413,
			"body_too_large",
		]);
		expect(await code(await send({ file: "text" }))).toEqual([415, "unsupported_media_type"]);
		expect(await code(await send(new FormData()))).toEqual([400, "invalid_request"]);
		state.allowed = false;
		expect(await code(await send(form()))).toEqual([403, "forbidden"]);
		expect(state.heard).not.toHaveBeenCalled();
	});

	it("passes on a failure of the transcription with its status", async () => {
		const who = await testCaller();
		state.heard.mockResolvedValue({ ok: false, kind: "failed", status: 502, reason: "No answer." });
		const res = await who.app(route.POST, PATH, { method: "POST", body: form() });
		expect([res.status, (await res.json()).code]).toEqual([502, "upstream_error"]);
	});

	it("takes a recording over the usual body limit", async () => {
		const who = await testCaller();
		const res = await who.app(route.POST, PATH, {
			method: "POST",
			body: form("a.wav", "audio/wav", 16 * 1024 * 1024),
			headers: { "content-length": String(16 * 1024 * 1024 + 300) },
		});
		expect(res.status).toBe(200);
	});

	it("refuses a signed-out request", async () => {
		const who = await testCaller();
		const res = await who.signedOut(route.POST, PATH, { method: "POST", body: form() });
		expect(res.status).toBeGreaterThanOrEqual(401);
		expect(res.status).toBeLessThanOrEqual(403);
		expect(state.heard).not.toHaveBeenCalled();
	});
});
