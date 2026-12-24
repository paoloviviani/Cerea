/**
 * The words of a gateway or provider stay out of `/api/v3/tools` refusals: the real reading and
 * transcription modules mark them, so only the network is stubbed here (and the app's gateway token).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ directOcr: "" }));
vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	const appConfig = new Proxy({} as typeof real.appConfig, {
		get: (_, key: keyof typeof real.appConfig) =>
			key === "CHAT_OCR_BASE_URL"
				? state.directOcr
				: key === "CHAT_OCR_MODEL" && state.directOcr
					? "org/direct"
					: real.appConfig[key],
	});
	return { ...real, appConfig };
});
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	accessTokenFor: async () => ({ value: "gw", expiresAt: new Date(Date.now() + 3_600_000) }),
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const uploads = await import("../../../../../routes/api/v3/uploads/+server.ts");
const upload = await import("../../../../../routes/api/v3/uploads/[id]/+server.ts");
const extractions = await import("../../../../../routes/api/v3/tools/extractions/+server.ts");
const transcripts = await import("../../../../../routes/api/v3/tools/transcripts/+server.ts");

const WORDS = "raw upstream words";
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");
const WAV = Buffer.concat([Buffer.from("RIFF$\0\0\0WAVEfmt "), Buffer.alloc(32)]);

const asked: string[] = [];
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
	const real = globalThis.fetch;
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (/\/models(\?|$)/.test(url)) {
			return json({
				data: [
					{ id: "org/reader", kind: "ocr", local: true },
					{ id: "org/whisper", kind: "transcription" },
				],
			});
		}
		if (/\/(ocr|audio\/transcriptions)$/.test(url)) {
			asked.push(url);
			return json({ error: { message: WORDS } }, 400);
		}
		return real(input, init);
	});
});
afterEach(async () => {
	vi.unstubAllGlobals();
	state.directOcr = "";
	asked.length = 0;
	await collections.transferTickets.deleteMany({});
	await collections.transferChunks.deleteMany({});
	await cleanupTestData();
});

async function refusal(
	path: "extractions" | "transcripts",
	bytes: Buffer,
	name: string,
	who: "app" | "web" = "app"
) {
	const caller = await testCaller();
	// The web session's gateway credential, which the test's cookie alone does not carry.
	const asWeb: typeof caller.web = (handler, path, options) =>
		caller.web(handler, path, { ...options, locals: { ...caller.locals, token: "web-token" } });
	const call = who === "web" ? asWeb : caller.app;
	const b64 = (value: string) => Buffer.from(value).toString("base64");
	const created = await call(uploads.POST, "/api/v3/uploads", {
		method: "POST",
		headers: {
			"tus-resumable": "1.0.0",
			"upload-length": String(bytes.length),
			"upload-metadata": `filename ${b64(name)}`,
		},
	});
	const id = created.headers.get("location")?.split("/").at(-1) as string;
	await call(upload.PATCH, `/api/v3/uploads/${id}`, {
		method: "PATCH",
		params: { id },
		headers: {
			"tus-resumable": "1.0.0",
			"content-type": "application/offset+octet-stream",
			"content-length": String(bytes.length),
			"upload-offset": "0",
		},
		body: new Blob([new Uint8Array(bytes)]),
	});
	const route = path === "extractions" ? extractions.POST : transcripts.POST;
	const res = await call(route, `/api/v3/tools/${path}`, {
		method: "POST",
		body: { uploadId: id },
	});
	return res.text();
}

describe("/api/v3/tools refusals", () => {
	it.each([
		["a document reader", "extractions", PDF, "a.pdf", ""],
		["a reader called directly", "extractions", PDF, "a.pdf", "http://ocr.invalid/v1"],
		["a transcription model", "transcripts", WAV, "a.wav", ""],
	] as const)("does not quote %s", async (_, path, bytes, name, directOcr) => {
		state.directOcr = directOcr;
		const body = await refusal(path, bytes, name);
		expect(asked).toHaveLength(1);
		expect(body).toContain('"code":"upstream_error"');
		expect(body).not.toContain(WORDS);
	});

	it("quotes it to the web interface's own session, as the old routes did", async () => {
		const body = await refusal("transcripts", WAV, "a.wav", "web");
		expect(body).toContain(WORDS);
	});
});
