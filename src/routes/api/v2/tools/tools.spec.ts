import { ObjectId } from "mongodb";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	transcribe: vi.fn(),
	models: vi.fn(),
	resolve: vi.fn(),
	extract: vi.fn(),
	readers: vi.fn(),
}));

vi.mock("#lib/server/transcribeFile.ts", () => ({
	transcribeFileForUser: mocks.transcribe,
	classifyMedia: async () => ({ mime: "audio/wav", filename: "a.wav", video: false }),
}));
vi.mock("#lib/server/transcription.ts", () => ({
	transcriptionModelsFor: mocks.models,
	resolveTranscriptionModel: mocks.resolve,
}));
vi.mock("#lib/server/extractFile.ts", async () => {
	const actual = await vi.importActual<typeof import("#lib/server/extractFile.ts")>(
		"#lib/server/extractFile.ts"
	);
	return { ...actual, extractDocumentForUser: mocks.extract };
});
vi.mock("#lib/server/knowledge/readers.ts", () => ({ readerModelsFor: mocks.readers }));

import { ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { TEST_ORIGIN, testRequest } from "#lib/server/__tests__/testRequest.ts";
import { POST as transcribe } from "./transcribe/+server";
import { POST as extract } from "./extract/+server";
import { GET as listRuns } from "./runs/+server";
import { DELETE as deleteRun, GET as getRun } from "./runs/[id]/+server";
import { collections } from "#lib/server/database.ts";
import { countBlobs } from "#lib/server/blobs/testing.ts";
import { toolRunOwnerKey } from "#lib/server/tools/runs.ts";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	await cleanupTestData();
});
beforeEach(() => {
	vi.clearAllMocks();
	mocks.models.mockResolvedValue(["whisper-1", "whisper-2"]);
	mocks.resolve.mockResolvedValue({ model: "whisper-1" });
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

	it("transcribes one file as the user and keeps it as an entry of theirs", async () => {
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
		const body = (await res.json()) as { run: { id: string; name: string; size: number } };
		expect(body).toMatchObject({
			text: "hello",
			model: "whisper-1",
			cached: false,
			filename: "a.wav",
			language: "en",
			durationSeconds: 7,
			run: { name: "a.wav", size: 8, tool: "transcription" },
		});
		const call = mocks.transcribe.mock.calls[0][0];
		expect(call).toMatchObject({
			token: "tok",
			name: "a.wav",
			language: "it",
			model: "whisper-2",
			billHeaders: { "x-bill-to": "org-1" },
		});
		expect(call.cacheOwnerId).toBeUndefined();
		expect(call.cacheConversationId).toBeUndefined();
		const row = await collections.toolRuns.findOne({ _id: new ObjectId(body.run.id) });
		expect(String(row?.userId)).toBe(String(await writeOwnerKey(user.user._id)));
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(body.run.id) })).toBe(2);
	});

	it("runs a stored entry again by id: the same options reuse the result, other options add one", async () => {
		const { locals } = await signedIn();
		mocks.transcribe.mockImplementation(async (input: { language?: string; model?: string }) => ({
			ok: true,
			text: `text ${input.language ?? "auto"}`,
			model: input.model ?? "whisper-1",
			sha256: "x",
			cached: false,
		}));
		const first = await post(
			transcribe,
			path,
			locals,
			upload({ file: file("a.wav"), language: "it" })
		);
		const { run } = (await first.json()) as { run: { id: string } };
		expect(mocks.transcribe).toHaveBeenCalledTimes(1);
		// The default model resolved is the key: naming it explicitly is the same result.
		const same = await post(
			transcribe,
			path,
			locals,
			upload({ runId: run.id, language: "it", model: "whisper-1" })
		);
		expect(await same.json()).toMatchObject({ text: "text it", cached: true, filename: "a.wav" });
		const defaulted = await post(
			transcribe,
			path,
			locals,
			upload({ runId: run.id, language: "it" })
		);
		expect(await defaulted.json()).toMatchObject({ cached: true });
		expect(mocks.transcribe).toHaveBeenCalledTimes(1);

		const other = await post(transcribe, path, locals, upload({ runId: run.id, language: "en" }));
		expect(await other.json()).toMatchObject({
			text: "text en",
			cached: false,
			run: { id: run.id, results: [{}, {}] },
		});
		expect(mocks.transcribe).toHaveBeenCalledTimes(2);
		// The stored file was what the helper got: no upload.
		expect(mocks.transcribe.mock.calls[1][0].bytes).toHaveLength(8);
		expect(await collections.toolRuns.countDocuments({})).toBe(1);
	});

	it("keeps nothing of a new upload that failed, and the entry of a failed re-run stays as it was", async () => {
		const { locals } = await signedIn();
		mocks.transcribe.mockResolvedValueOnce({
			ok: false,
			kind: "empty",
			status: 422,
			reason: "no speech",
		});
		expect((await post(transcribe, path, locals, upload({ file: file("a.wav") }))).status).toBe(
			422
		);
		expect(await collections.toolRuns.countDocuments({})).toBe(0);
		expect(await countBlobs({ "metadata.toolRun": true })).toBe(0);

		mocks.transcribe.mockResolvedValueOnce({
			ok: true,
			text: "ok",
			model: "whisper-1",
			sha256: "x",
			cached: false,
		});
		const made = await post(transcribe, path, locals, upload({ file: file("b.wav") }));
		const { run } = (await made.json()) as { run: { id: string } };
		mocks.transcribe.mockResolvedValueOnce({
			ok: false,
			kind: "unreachable",
			status: 502,
			reason: "down",
		});
		expect(
			(await post(transcribe, path, locals, upload({ runId: run.id, language: "fr" }))).status
		).toBe(502);
		const row = await collections.toolRuns.findOne({ _id: new ObjectId(run.id) });
		expect(row?.results).toHaveLength(1);
	});

	it("does not run another user's entry: it is a 404 and nothing is called", async () => {
		const { locals } = await signedIn();
		mocks.transcribe.mockResolvedValue({
			ok: true,
			text: "mine",
			model: "whisper-1",
			sha256: "x",
			cached: false,
		});
		const made = await post(transcribe, path, locals, upload({ file: file("a.wav") }));
		const { run } = (await made.json()) as { run: { id: string } };
		const stranger = await signedIn();
		mocks.transcribe.mockClear();
		const res = await post(transcribe, path, stranger.locals, upload({ runId: run.id }));
		expect(res.status).toBe(404);
		expect(mocks.transcribe).not.toHaveBeenCalled();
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

	it("keeps the document as an entry, and reads it again by id: same reader and pages reuse the text", async () => {
		const { locals } = await signedIn();
		mocks.extract.mockResolvedValue(ok);
		const first = await post(
			extract,
			path,
			locals,
			upload({ file: file("a.pdf"), pages: "3, 2", reader: "mistral-ocr" })
		);
		const { run } = (await first.json()) as {
			run: { id: string; name: string; tool: string; producedBy: string };
		};
		expect(run).toMatchObject({ name: "a.pdf", tool: "extraction", producedBy: "markitdown" });
		expect(mocks.extract).toHaveBeenCalledTimes(1);

		// "2-3" and "3, 2" are the same pages.
		const same = await post(
			extract,
			path,
			locals,
			upload({ runId: run.id, pages: "2-3", reader: "mistral-ocr" })
		);
		expect(await same.json()).toMatchObject({ text: "# Title", cached: true, filename: "a.pdf" });
		expect(mocks.extract).toHaveBeenCalledTimes(1);

		const other = await post(extract, path, locals, upload({ runId: run.id }));
		expect(await other.json()).toMatchObject({ cached: false, run: { id: run.id } });
		expect(mocks.extract).toHaveBeenCalledTimes(2);
		expect(mocks.extract.mock.calls[1][0].bytes).toHaveLength(8);
	});

	it("keeps nothing when the read fails, and a transcription entry is not an extraction's", async () => {
		const { locals } = await signedIn();
		mocks.extract.mockResolvedValueOnce({
			ok: false,
			kind: "no-reader",
			status: 503,
			reason: "No document reader is set up yet.",
		});
		await post(extract, path, locals, upload({ file: file("a.pdf") }));
		expect(await collections.toolRuns.countDocuments({})).toBe(0);

		mocks.transcribe.mockResolvedValue({
			ok: true,
			text: "t",
			model: "whisper-1",
			sha256: "x",
			cached: false,
		});
		const made = await post(
			transcribe,
			"/api/v2/tools/transcribe",
			locals,
			upload({ file: file("a.wav") })
		);
		const { run } = (await made.json()) as { run: { id: string } };
		expect((await post(extract, path, locals, upload({ runId: run.id }))).status).toBe(404);
	});
});

describe("the Tools history API", () => {
	const get = (handler: typeof listRuns, path: string, locals: App.Locals, params = {}) =>
		testRequest(handler as never, { path, locals, params });

	async function made(locals: App.Locals, name: string) {
		mocks.transcribe.mockResolvedValue({
			ok: true,
			text: `text of ${name}`,
			model: "whisper-1",
			sha256: "x",
			cached: false,
		});
		const res = await post(
			transcribe,
			"/api/v2/tools/transcribe",
			locals,
			upload({ file: file(name) })
		);
		return ((await res.json()) as { run: { id: string } }).run.id;
	}

	it("lists only the caller's entries of the tool asked for, newest first", async () => {
		const mine = await signedIn();
		const theirs = await signedIn();
		await made(mine.locals, "one.wav");
		await made(mine.locals, "two.wav");
		await made(theirs.locals, "theirs.wav");
		const res = await get(listRuns, "/api/v2/tools/runs?tool=transcription", mine.locals);
		const body = (await res.json()) as { runs: { name: string }[]; hasMore: boolean };
		expect(body.runs.map((r) => r.name)).toEqual(["two.wav", "one.wav"]);
		expect(body.hasMore).toBe(false);
		const none = await get(listRuns, "/api/v2/tools/runs?tool=extraction", mine.locals);
		expect(((await none.json()) as { runs: unknown[] }).runs).toEqual([]);
		expect((await get(listRuns, "/api/v2/tools/runs?tool=x", mine.locals)).status).toBe(400);
	});

	it("opens one entry with its stored result, for its owner only", async () => {
		const mine = await signedIn();
		const theirs = await signedIn();
		const id = await made(mine.locals, "one.wav");
		const res = await get(getRun, `/api/v2/tools/runs/${id}`, mine.locals, { id });
		expect(await res.json()).toMatchObject({
			run: { id, name: "one.wav" },
			result: { text: "text of one.wav", filename: "one.wav" },
		});
		expect((await get(getRun, `/api/v2/tools/runs/${id}`, theirs.locals, { id })).status).toBe(404);
	});

	it("deletes an entry with its file and result; another user's id is a 404 and deletes nothing", async () => {
		const mine = await signedIn();
		const theirs = await signedIn();
		const id = await made(mine.locals, "one.wav");
		const del = (locals: App.Locals) =>
			testRequest(deleteRun as never, {
				path: `/api/v2/tools/runs/${id}`,
				method: "DELETE",
				locals,
				params: { id },
				headers: { origin: TEST_ORIGIN },
			});
		expect((await del(theirs.locals)).status).toBe(404);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(id) })).toBe(2);
		expect((await del(mine.locals)).status).toBe(200);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(id) })).toBe(0);
		expect(await collections.toolRuns.countDocuments({})).toBe(0);
		expect((await del(mine.locals)).status).toBe(404);
	});

	it("needs a signed-in user", async () => {
		const anon = { sessionId: "anon", isAdmin: false } as App.Locals;
		expect((await get(listRuns, "/api/v2/tools/runs?tool=transcription", anon)).status).toBe(401);
		const id = new ObjectId().toString();
		expect((await get(getRun, `/api/v2/tools/runs/${id}`, anon, { id })).status).toBe(401);
	});
});
