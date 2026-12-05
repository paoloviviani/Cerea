import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	transcribe: vi.fn(),
	models: vi.fn(),
	extract: vi.fn(),
	readers: vi.fn(),
}));

vi.mock("$lib/server/transcribeFile", () => ({ transcribeFileForUser: mocks.transcribe }));
vi.mock("$lib/server/transcription", () => ({ transcriptionModelsFor: mocks.models }));
vi.mock("$lib/server/extractFile", async () => {
	const actual =
		await vi.importActual<typeof import("$lib/server/extractFile")>("$lib/server/extractFile");
	return { ...actual, extractDocumentForUser: mocks.extract };
});
vi.mock("$lib/server/knowledge/readers", () => ({ readerModelsFor: mocks.readers }));

import { ready } from "$lib/server/database";
import { cleanupTestData, createTestUser } from "$lib/server/api/__tests__/testHelpers";
import { TEST_ORIGIN, testRequest } from "$lib/server/__tests__/testRequest";
import { POST as transcribe } from "./transcribe/+server";
import { POST as extract } from "./extract/+server";

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	await cleanupTestData();
});
beforeEach(() => {
	vi.clearAllMocks();
	mocks.models.mockResolvedValue(["whisper-1", "whisper-2"]);
	mocks.readers.mockResolvedValue([
		{ id: "markitdown", local: true },
		{ id: "mistral-ocr", local: false },
	]);
});

const upload = (fields: Record<string, string | File>) => {
	const form = new FormData();
	for (const [k, v] of Object.entries(fields)) form.set(k, v);
	return form;
};
const file = (name: string, bytes = 8, type = "application/octet-stream") =>
	new File([new Uint8Array(bytes)], name, { type });

const post = (
	handler: typeof transcribe,
	path: string,
	locals: App.Locals,
	body?: FormData,
	headers?: HeadersInit
) =>
	testRequest(handler, {
		path,
		method: "POST",
		locals,
		body,
		// A multipart POST is a form post: `handle`'s CSRF check wants the app's own Origin.
		headers: { origin: TEST_ORIGIN, ...(headers as Record<string, string>) },
	});

async function signedIn() {
	const user = await createTestUser();
	return { user, locals: { ...user.locals, token: "tok" } as App.Locals };
}

describe("POST /api/v2/tools/transcribe", () => {
	const path = "/api/v2/tools/transcribe";

	it("transcribes one file as the user, keeping the transcript for its owner only", async () => {
		const { user, locals } = await signedIn();
		mocks.transcribe.mockResolvedValue({
			ok: true,
			text: "hello",
			model: "whisper-1",
			language: "en",
			durationSeconds: 7,
			sha256: "x",
			cached: false,
		});
		const res = await post(
			transcribe,
			path,
			{ ...locals, billingOrganization: "org-1" },
			upload({ file: file("a.wav"), language: "it", model: "whisper-2" })
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			text: "hello",
			model: "whisper-1",
			cached: false,
			filename: "a.wav",
			language: "en",
			durationSeconds: 7,
		});
		const call = mocks.transcribe.mock.calls[0][0];
		expect(call).toMatchObject({
			token: "tok",
			name: "a.wav",
			language: "it",
			model: "whisper-2",
			cacheOwnerId: user.user._id.toString(),
			billHeaders: { "x-bill-to": "org-1" },
		});
		expect(call.cacheConversationId).toBeUndefined();
	});

	it("needs a signed-in user", async () => {
		const res = await post(
			transcribe,
			path,
			{ sessionId: "anon", isAdmin: false } as App.Locals,
			upload({ file: file("a.wav") })
		);
		expect(res.status).toBe(401);
		expect(mocks.transcribe).not.toHaveBeenCalled();
	});

	it("refuses a missing file, a bad language and a model the user may not use", async () => {
		const { locals } = await signedIn();
		expect((await post(transcribe, path, locals, upload({ language: "it" }))).status).toBe(400);
		expect(
			(
				await post(
					transcribe,
					path,
					locals,
					upload({ file: file("a.wav"), language: "not a code!" })
				)
			).status
		).toBe(400);
		const res = await post(
			transcribe,
			path,
			locals,
			upload({ file: file("a.wav"), model: "gpt-x" })
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ kind: "refused" });
		expect(mocks.transcribe).not.toHaveBeenCalled();
	});

	it("refuses a recording over 25 MB, from the header or the file, before the helper", async () => {
		const { locals } = await signedIn();
		const big = await post(
			transcribe,
			path,
			locals,
			upload({ file: file("long.wav", 25 * 1024 * 1024 + 1) })
		);
		expect(big.status).toBe(413);
		expect(((await big.json()) as { error: string }).error).toContain("25 MB");
		const header = await post(transcribe, path, locals, upload({ file: file("a.wav") }), {
			"content-length": String(40 * 1024 * 1024),
		});
		expect(header.status).toBe(413);
		expect(mocks.transcribe).not.toHaveBeenCalled();
	});

	it("answers an unsupported type and a gateway failure with the helper's reason and status", async () => {
		const { locals } = await signedIn();
		mocks.transcribe.mockResolvedValueOnce({
			ok: false,
			kind: "unsupported",
			status: 415,
			reason: '"a.txt" is not a recording the transcription model takes.',
		});
		let res = await post(transcribe, path, locals, upload({ file: file("a.txt") }));
		expect(res.status).toBe(415);
		expect(await res.json()).toEqual({
			error: '"a.txt" is not a recording the transcription model takes.',
			kind: "unsupported",
		});
		mocks.transcribe.mockResolvedValueOnce({
			ok: false,
			kind: "unreachable",
			status: 502,
			reason: "The transcription service could not be reached.",
		});
		res = await post(transcribe, path, locals, upload({ file: file("a.wav") }));
		expect(res.status).toBe(502);
		expect(await res.json()).toMatchObject({
			error: "The transcription service could not be reached.",
			kind: "unreachable",
		});
	});
});

describe("POST /api/v2/tools/extract", () => {
	const path = "/api/v2/tools/extract";
	const ok = {
		ok: true,
		text: "# Title",
		pages: 3,
		reader: "markitdown",
		mime: "application/pdf",
		sha256: "x",
		pagesSelected: true,
		wholeRead: false,
		pagesIgnored: false,
		unpaged: false,
		readerFallback: false,
	};

	it("extracts one document as the user, with the page range and the picked reader", async () => {
		const { locals } = await signedIn();
		mocks.extract.mockResolvedValue(ok);
		const res = await post(
			extract,
			path,
			locals,
			upload({ file: file("a.pdf"), pages: "2-3, 7", reader: "mistral-ocr" })
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			text: "# Title",
			pages: 3,
			filename: "a.pdf",
			reader: "markitdown",
			wholeRead: false,
		});
		expect(mocks.extract.mock.calls[0][0]).toMatchObject({
			token: "tok",
			name: "a.pdf",
			pages: [2, 3, 7],
			readerModel: "mistral-ocr",
		});
	});

	it("needs a signed-in user", async () => {
		const res = await post(
			extract,
			path,
			{ sessionId: "anon", isAdmin: false } as App.Locals,
			upload({ file: file("a.pdf") })
		);
		expect(res.status).toBe(401);
	});

	it("refuses a missing file, a bad page range and a reader the user may not use", async () => {
		const { locals } = await signedIn();
		expect((await post(extract, path, locals, upload({ pages: "1" }))).status).toBe(400);
		const range = await post(extract, path, locals, upload({ file: file("a.pdf"), pages: "two" }));
		expect(range.status).toBe(400);
		expect(((await range.json()) as { error: string }).error).toContain("Cannot read pages");
		const reader = await post(
			extract,
			path,
			locals,
			upload({ file: file("a.pdf"), reader: "nope" })
		);
		expect(reader.status).toBe(400);
		expect(mocks.extract).not.toHaveBeenCalled();
	});

	it("refuses a document over 30 MB before the helper", async () => {
		const { locals } = await signedIn();
		const res = await post(
			extract,
			path,
			locals,
			upload({ file: file("big.pdf", 30 * 1024 * 1024 + 1) })
		);
		expect(res.status).toBe(413);
		expect(((await res.json()) as { error: string }).error).toContain("30 MB");
		expect(mocks.extract).not.toHaveBeenCalled();
	});

	it("answers an unsupported type, a missing reader and a privacy refusal with the reason", async () => {
		const { locals } = await signedIn();
		mocks.extract.mockResolvedValueOnce({
			ok: false,
			kind: "unsupported",
			status: 415,
			reason: '"a.txt" is not a document the reader takes.',
		});
		let res = await post(extract, path, locals, upload({ file: file("a.txt") }));
		expect(res.status).toBe(415);
		expect(((await res.json()) as { error: string }).error).toContain("not a document");
		mocks.extract.mockResolvedValueOnce({
			ok: false,
			kind: "no-reader",
			status: 503,
			reason: "No document reader is set up yet.",
		});
		res = await post(extract, path, locals, upload({ file: file("a.pdf") }));
		expect(res.status).toBe(503);
		mocks.extract.mockResolvedValueOnce({
			ok: false,
			kind: "refused",
			status: 403,
			reason: "A privacy rule refused it.",
			withheld: { rule: "no-pii" },
		});
		res = await post(extract, path, locals, upload({ file: file("a.pdf") }));
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			error: "A privacy rule refused it.",
			kind: "refused",
			withheld: { rule: "no-pii" },
		});
	});
});
