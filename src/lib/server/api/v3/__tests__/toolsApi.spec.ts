/** `/api/v3/tools`, through the real request hook. The models are stubbed; storage is real. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";

const state = vi.hoisted(() => ({
	extract: vi.fn(),
	transcribe: vi.fn(),
	synthesize: vi.fn(),
	voices: vi.fn(),
	status: vi.fn(),
}));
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
vi.mock("#lib/server/extractFile.ts", async (original) => ({
	...(await original<typeof import("#lib/server/extractFile.ts")>()),
	extractDocumentForUser: state.extract,
}));
vi.mock("#lib/server/knowledge/readers.ts", async (original) => ({
	...(await original<typeof import("#lib/server/knowledge/readers.ts")>()),
	readerModelsFor: async () => [{ id: "org/reader", local: true }],
}));
vi.mock("#lib/server/transcribeFile.ts", async (original) => ({
	...(await original<typeof import("#lib/server/transcribeFile.ts")>()),
	transcribeFileForUser: state.transcribe,
}));
vi.mock("#lib/server/transcription.ts", async (original) => ({
	...(await original<typeof import("#lib/server/transcription.ts")>()),
	resolveTranscriptionModel: async () => ({ model: "org/whisper", source: "stored" }),
	transcriptionModelsFor: async () => ["org/whisper"],
}));
vi.mock("#lib/server/speech.ts", async (original) => ({
	...(await original<typeof import("#lib/server/speech.ts")>()),
	synthesizeSpeech: state.synthesize,
	listSpeechVoices: state.voices,
}));
vi.mock("#lib/server/tools/status.ts", () => ({ toolsStatus: state.status }));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData, createTestConversation } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { takeUploads } = await import("#lib/server/uploads/userUploads.ts");
const { testCaller } = await import("./appCaller.ts");
const { toolRunPage } = await import("../tools.ts");
const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
const uploads = await import("../../../../../routes/api/v3/uploads/+server.ts");
const upload = await import("../../../../../routes/api/v3/uploads/[id]/+server.ts");
const tools = await import("../../../../../routes/api/v3/tools/+server.ts");
const extractions = await import("../../../../../routes/api/v3/tools/extractions/+server.ts");
const transcripts = await import("../../../../../routes/api/v3/tools/transcripts/+server.ts");
const voices = await import("../../../../../routes/api/v3/tools/voices/+server.ts");
const speech = await import("../../../../../routes/api/v3/tools/speech/+server.ts");
const runs = await import("../../../../../routes/api/v3/tools/runs/+server.ts");
const run = await import("../../../../../routes/api/v3/tools/runs/[id]/+server.ts");

type Caller = Awaited<ReturnType<typeof testCaller>>["app"];

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");
/** An MP4 container's first box, which no message takes. */
const VIDEO = Buffer.concat([
	Buffer.from([0, 0, 0, 0x18]),
	Buffer.from("ftypmp42\0\0\0\0mp42isom"),
	Buffer.alloc(64),
]);

beforeEach(() => {
	state.extract.mockReset().mockResolvedValue({
		ok: true,
		text: "# Title",
		pages: 1,
		mime: "application/pdf",
		reader: "org/reader",
		sha256: "x",
		pagesSelected: false,
		wholeRead: false,
		pagesIgnored: false,
		unpaged: false,
		readerFallback: false,
	});
	state.transcribe
		.mockReset()
		.mockResolvedValue({ ok: true, text: "hello", model: "org/whisper", durationSeconds: 3 });
	state.synthesize.mockReset().mockResolvedValue({
		ok: true,
		audio: new Uint8Array([1, 2, 3]).buffer,
		contentType: "audio/mpeg",
		filename: "speech.mp3",
	});
	state.voices.mockReset().mockResolvedValue({
		voices: [{ id: "alto", label: "Alto" }],
		defaultVoice: null,
	});
});
afterEach(async () => {
	await collections.toolRuns.deleteMany({});
	await collections.transferTickets.deleteMany({});
	await collections.transferChunks.deleteMany({});
	await cleanupTestData();
});

async function uploaded(
	as: Caller,
	bytes: Buffer,
	name = "a.pdf",
	type = "application/pdf",
	purpose?: string
) {
	const b64 = (value: string) => Buffer.from(value).toString("base64");
	const created = await as(uploads.POST, "/api/v3/uploads", {
		method: "POST",
		headers: {
			"tus-resumable": "1.0.0",
			"upload-length": String(bytes.length),
			"upload-metadata": `filename ${b64(name)},filetype ${b64(type)}${
				purpose ? `,purpose ${b64(purpose)}` : ""
			}`,
		},
	});
	expect(created.status).toBe(201);
	const id = created.headers.get("location")?.split("/").at(-1) as string;
	const sent = await as(upload.PATCH, `/api/v3/uploads/${id}`, {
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
	expect(sent.status, await sent.clone().text()).toBe(204);
	return id;
}

const post = (as: Caller, handler: RequestHandler, path: string, body: unknown) =>
	as(handler, `/api/v3/tools/${path}`, { method: "POST", body });
const extract = (as: Caller, body: unknown) => post(as, extractions.POST, "extractions", body);
const transcript = (as: Caller, body: unknown) => post(as, transcripts.POST, "transcripts", body);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response) => (await res.json()) as Record<string, any>;
const history = (as: Caller, query: string) => as(runs.GET, `/api/v3/tools/runs?${query}`);
const entry = (as: Caller, id: string, query = "") =>
	as(run.GET, `/api/v3/tools/runs/${id}${query}`, { params: { id } });

describe("/api/v3/tools", () => {
	it("says what works and with which models, for an app and the web", async () => {
		const who = await testCaller();
		const offered = { available: true, reachable: true };
		state.status.mockResolvedValue({
			extraction: {
				...offered,
				readers: [{ id: "org/reader", local: true }],
				default: "org/reader",
				pdfOnly: false,
				maxBytes: 10,
			},
			transcription: { ...offered, models: [], default: null, maxBytes: 5 },
			speech: { ...offered, models: ["tts"], default: "tts", maxCharacters: 100 },
		});
		for (const as of [who.app, who.web]) {
			const res = await as(tools.GET, "/api/v3/tools");
			expect(res.status).toBe(200);
			expect(await json(res)).toMatchObject({
				extraction: {
					documentReaders: [{ id: "org/reader", local: true }],
					defaultDocumentReaderId: "org/reader",
				},
				transcription: { modelIds: [], defaultModelId: null },
				speech: { modelIds: ["tts"], defaultModelId: "tts", maxChars: 100 },
			});
		}
		expect(state.status).toHaveBeenCalledWith(`gw-${who.user._id}`);
	});

	it("refuses a signed-out caller everywhere", async () => {
		const who = await testCaller();
		const none = who.signedOut;
		const answers = [
			await none(tools.GET, "/api/v3/tools"),
			await extract(none, { uploadId: "a" }),
			await transcript(none, { uploadId: "a" }),
			await none(voices.GET, "/api/v3/tools/voices?model=m"),
			await post(none, speech.POST, "speech", { input: "x" }),
			await history(none, "tool=extraction"),
			await entry(none, "0".repeat(24)),
			await none(run.DELETE, `/api/v3/tools/runs/x`, { method: "DELETE", params: { id: "x" } }),
		];
		expect(answers.map((res) => res.status)).toEqual(Array(8).fill(401));
	});

	it("reads an upload, keeps it, and does not bill the same upload twice", async () => {
		const who = await testCaller();
		const id = await uploaded(who.app, PDF);
		const first = await extract(who.app, { uploadId: id, pages: "1" });
		expect(first.status, await first.clone().text()).toBe(200);
		expect(await json(first)).toMatchObject({
			text: "# Title",
			name: "a.pdf",
			type: "application/pdf",
			cached: false,
			documentReaderId: "org/reader",
			run: { id, tool: "extraction", type: "application/pdf" },
		});

		const again = await json(await extract(who.app, { uploadId: id, pages: "1" }));
		expect(again).toMatchObject({ cached: true, text: "# Title", run: { id } });
		expect(state.extract).toHaveBeenCalledTimes(1);

		// Other options run the stored file again.
		const other = await json(await extract(who.web, { runId: id, documentReaderId: "org/reader" }));
		expect(other.run.results).toHaveLength(2);
		expect(state.extract).toHaveBeenCalledTimes(2);

		// The upload is used up: the other tool cannot take it.
		expect((await transcript(who.app, { uploadId: id })).status).toBe(409);
	});

	it("keeps one entry whole when a second call takes over a silent upload", async () => {
		const who = await testCaller();
		const id = await uploaded(who.app, PDF);
		const done = await state.extract();
		state.extract.mockClear();
		let finish = () => {};
		state.extract.mockImplementationOnce(
			() => new Promise((resolve) => (finish = () => resolve(done)))
		);
		const first = extract(who.app, { uploadId: id });
		await vi.waitFor(() => expect(state.extract).toHaveBeenCalledTimes(1));
		await collections.transferTickets.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { "userUpload.claim.at": new Date(Date.now() - 3_600_000) } }
		);
		expect((await extract(who.app, { uploadId: id, pages: "1" })).status).toBe(200);
		finish();
		expect((await first).status).toBe(200);

		const detail = await json(await entry(who.app, id));
		expect(detail.run.results).toHaveLength(2);
		for (const { key } of detail.run.results) {
			expect((await json(await entry(who.app, id, `?result=${key}`))).result.text).toBe("# Title");
		}
		expect((await json(await extract(who.app, { runId: id, pages: "2" }))).cached).toBe(false);
	});

	it("makes one result once, and keeps all that are made at once", async () => {
		const who = await testCaller();
		const id = await uploaded(who.app, PDF);
		await extract(who.app, { uploadId: id });
		const done = await state.extract();
		state.extract.mockClear();
		const waiting: (() => void)[] = [];
		state.extract.mockImplementation(
			() => new Promise((resolve) => waiting.push(() => resolve(done)))
		);
		const calls = ["1", "1", "2", "3"].map((pages) => extract(who.app, { runId: id, pages }));
		// Every call that reaches the reader is left running until the other was refused.
		const refused = await Promise.race(calls);
		expect((await json(refused)).code).toBe("conflict");
		await vi.waitFor(() => expect(waiting).toHaveLength(3));
		waiting.forEach((finish) => finish());
		const statuses = (await Promise.all(calls)).map((res) => res.status);
		expect(statuses.sort()).toEqual([200, 200, 200, 409]);
		expect(state.extract).toHaveBeenCalledTimes(3);
		expect((await json(await entry(who.app, id))).run.results).toHaveLength(4);
		expect((await json(await extract(who.app, { runId: id, pages: "1" }))).cached).toBe(true);
	});

	it("runs only a few of a user's files at once", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const ids: string[] = [];
		for (let i = 0; i < 4; i++) ids.push(await uploaded(who.app, PDF, `${i}.pdf`));
		const theirs = await uploaded(other.app, PDF);
		const done = await state.extract();
		state.extract.mockClear();
		const waiting: (() => void)[] = [];
		const held = () => new Promise((resolve) => waiting.push(() => resolve(done)));
		for (let i = 0; i < 3; i++) state.extract.mockImplementationOnce(held);
		const calls = ids.slice(0, 3).map((uploadId) => extract(who.app, { uploadId }));
		await vi.waitFor(() => expect(waiting).toHaveLength(3));

		for (const res of [
			await extract(who.app, { uploadId: ids[3] }),
			await transcript(who.web, { uploadId: ids[3] }),
		]) {
			expect((await json(res)).code).toBe("rate_limited");
		}
		expect((await extract(other.app, { uploadId: theirs })).status).toBe(200);
		waiting.forEach((finish) => finish());
		await Promise.all(calls);
		expect((await extract(who.app, { uploadId: ids[3] })).status).toBe(200);
	});

	it("holds a cleared run's place and claim until its work has ended", async () => {
		const who = await testCaller();
		const ids: string[] = [];
		for (let i = 0; i < 4; i++) ids.push(await uploaded(who.app, PDF, `${i}.pdf`));
		// A stored file to run again: the claim on its result.
		const stored = ids[3];
		await extract(who.app, { uploadId: stored });
		const done = await state.extract();
		state.extract.mockClear();
		const signals: AbortSignal[] = [];
		const ends: (() => void)[] = [];
		// Ends some time after the abort, as a call being torn down does.
		const held = ({ signal }: { signal: AbortSignal }) =>
			new Promise((_, reject) => {
				signals.push(signal);
				ends.push(() => reject(signal.reason));
			});
		for (let i = 0; i < 3; i++) state.extract.mockImplementationOnce(held);
		const cleared = new AbortController();
		const from = (body: unknown) =>
			who.web(extractions.POST, "/api/v3/tools/extractions", {
				method: "POST",
				body,
				signal: cleared.signal,
			});
		const calls = [
			from({ runId: stored, pages: "1" }),
			from({ uploadId: ids[0] }),
			from({ uploadId: ids[1] }),
		];
		await vi.waitFor(() => expect(ends).toHaveLength(3));

		cleared.abort();
		expect(signals.map((signal) => signal.aborted)).toEqual([true, true, true]);
		const again = () => extract(who.web, { runId: stored, pages: "1" });
		expect((await json(await again())).code).toBe("conflict");
		expect((await json(await extract(who.web, { uploadId: ids[2] }))).code).toBe("rate_limited");
		expect(state.extract).toHaveBeenCalledTimes(3);

		ends.forEach((end) => end());
		await Promise.all(calls);
		expect((await again()).status).toBe(200);
		// The upload of a cleared run stays, to be sent again.
		expect((await extract(who.web, { uploadId: ids[0] })).status).toBe(200);

		state.extract.mockClear();
		expect((await from({ uploadId: ids[2] })).status).toBe(409);
		expect(state.extract).not.toHaveBeenCalled();
	});

	it("gives an app's run no signal: it goes on when the connection is lost", async () => {
		const who = await testCaller();
		const id = await uploaded(who.app, PDF);
		const lost = new AbortController();
		lost.abort();
		const res = await who.app(extractions.POST, "/api/v3/tools/extractions", {
			method: "POST",
			body: { uploadId: id },
			signal: lost.signal,
		});
		expect(res.status).toBe(200);
		expect(state.extract.mock.calls[0][0].signal).toBeUndefined();

		const sound = await uploaded(who.app, PDF, "b.pdf");
		const open = new AbortController();
		await who.web(transcripts.POST, "/api/v3/tools/transcripts", {
			method: "POST",
			body: { uploadId: sound },
			signal: open.signal,
		});
		expect(state.transcribe.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
	});

	it("keeps gateway words from a session that is not the web's", async () => {
		const who = await testCaller();
		const failed = {
			ok: false as const,
			kind: "refused",
			status: 400,
			reason: "raw upstream words",
			gatewayText: true,
		};
		state.extract.mockResolvedValue(failed);
		state.transcribe.mockResolvedValue(failed);
		state.synthesize.mockResolvedValue(failed);
		const file = await uploaded(who.app, PDF);
		const sound = await uploaded(who.app, PDF, "b.pdf");
		const not = { locals: { ...who.locals, token: "t", webSession: false } };
		for (const [handler, path, body] of [
			[extractions.POST, "extractions", { uploadId: file }],
			[transcripts.POST, "transcripts", { uploadId: sound }],
			[speech.POST, "speech", { input: "x" }],
		] as const) {
			const res = await who.web(handler, `/api/v3/tools/${path}`, {
				method: "POST",
				body,
				...not,
			});
			expect(await res.text()).not.toContain("raw upstream words");
		}
	});

	it("frees the upload when the reader fails, and quotes no gateway text", async () => {
		const who = await testCaller();
		const id = await uploaded(who.app, PDF);
		state.extract.mockResolvedValueOnce({
			ok: false,
			kind: "refused",
			status: 400,
			reason: "raw upstream words",
			gatewayText: true,
		});
		const failed = await extract(who.app, { uploadId: id });
		expect(failed.status).toBe(502);
		const problem = await json(failed);
		expect(problem.code).toBe("upstream_error");
		expect(problem.detail).not.toContain("raw upstream words");
		expect((await extract(who.app, { uploadId: id })).status).toBe(200);
	});

	it("leaves the upload free when its result could not be kept", async () => {
		const who = await testCaller();
		const id = await uploaded(who.app, PDF);
		const insert = vi
			.spyOn(collections.toolRuns, "insertOne")
			.mockRejectedValueOnce(new Error("no room"));
		const unkept = await json(await extract(who.app, { uploadId: id }));
		expect(unkept).toMatchObject({ text: "# Title" });
		expect(unkept).not.toHaveProperty("run");
		insert.mockRestore();
		expect((await json(await extract(who.app, { uploadId: id }))).run).toMatchObject({ id });
	});

	it("maps the reader's refusals and checks what is asked", async () => {
		const who = await testCaller();
		const id = await uploaded(who.app, PDF);
		const code = async (body: unknown) => (await json(await extract(who.app, body))).code;
		expect(await code({})).toBe("invalid_request");
		expect(await code({ uploadId: id, runId: id })).toBe("invalid_request");
		expect(await code({ uploadId: id, documentReaderId: "org/other" })).toBe("invalid_request");
		expect(await code({ uploadId: id, pages: "x" })).toBe("invalid_request");
		state.extract.mockResolvedValueOnce({ ok: false, kind: "no-reader", status: 503, reason: "n" });
		expect(await code({ uploadId: id })).toBe("unavailable");
		state.extract.mockResolvedValueOnce({
			ok: false,
			kind: "refused",
			status: 403,
			reason: "Withheld",
			withheld: { rule: "r" },
		});
		expect(await code({ uploadId: id })).toBe("file_withheld");
		expect(await code({ uploadId: "0".repeat(24) })).toBe("not_found");
		expect(await code({ uploadId: "nonsense" })).toBe("not_found");
		expect(await code({ runId: "0".repeat(24) })).toBe("not_found");
	});

	it("names the field of an upload made for something else", async () => {
		const who = await testCaller();
		const id = await uploaded(who.app, VIDEO, "a.mp4", "video/mp4", "recording");
		const res = await json(await extract(who.app, { uploadId: id }));
		expect(res).toMatchObject({ code: "invalid_request", fields: ["uploads"] });
	});

	it("keeps another user's uploads and history to their owner", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const id = await uploaded(who.app, PDF);
		expect((await extract(other.app, { uploadId: id })).status).toBe(404);
		await extract(who.app, { uploadId: id });
		for (const res of [
			await extract(other.app, { uploadId: id }),
			await extract(other.app, { runId: id }),
			await entry(other.app, id),
			await other.app(run.DELETE, `/api/v3/tools/runs/${id}`, {
				method: "DELETE",
				params: { id },
			}),
		]) {
			expect(res.status).toBe(404);
		}
		expect((await json(await history(other.app, "tool=extraction"))).items).toEqual([]);
	});

	it("takes a video only as a recording, and transcribes it", async () => {
		const who = await testCaller();
		const id = await uploaded(who.app, VIDEO, "clip.mp4", "video/mp4", "recording");
		const res = await transcript(who.app, { uploadId: id, language: "it" });
		expect(res.status, await res.clone().text()).toBe(200);
		expect(await json(res)).toMatchObject({
			text: "hello",
			model: "org/whisper",
			durationSeconds: 3,
			run: { id, tool: "transcription", type: "video/mp4" },
		});
		expect((await json(await transcript(who.app, { runId: id, language: "it" }))).cached).toBe(
			true
		);
		const bad = await json(await transcript(who.app, { runId: id, language: "italiano!" }));
		expect(bad.fields).toEqual(["body.language"]);
	});

	it("keeps an upload to what it was made for", async () => {
		const who = await testCaller();
		const video = await uploaded(who.app, VIDEO, "clip.mp4", "video/mp4", "recording");
		const output = await uploaded(who.app, PDF, "out.pdf", "application/pdf", "code_output");
		for (const res of [
			await extract(who.app, { uploadId: video }),
			await extract(who.app, { uploadId: output }),
			await transcript(who.app, { uploadId: output }),
		]) {
			expect((await json(res)).code).toBe("invalid_request");
		}
		const chat = await createTestConversation(who.locals);
		await expect(
			takeUploads(who.user._id, [video], chat, { messageId: "m", locals: who.locals })
		).rejects.toMatchObject({ code: "invalid_request" });
		expect((await transcript(who.app, { uploadId: video })).status).toBe(200);
	});

	it("refuses a recording over the limit before its bytes are sent", async () => {
		const who = await testCaller();
		const res = await who.app(uploads.POST, "/api/v3/uploads", {
			method: "POST",
			headers: {
				"tus-resumable": "1.0.0",
				"upload-length": String(26 * 1024 * 1024),
				"upload-metadata": `filename ${Buffer.from("a.mp4").toString("base64")},purpose ${Buffer.from("recording").toString("base64")}`,
			},
		});
		expect((await json(res)).code).toBe("file_too_large");
	});

	it("pages, reads and deletes the history", async () => {
		const who = await testCaller();
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			const id = await uploaded(who.app, PDF, `${i}.pdf`);
			await extract(who.app, { uploadId: id });
			ids.push(id);
		}
		const first = await json(await history(who.app, "tool=extraction&limit=2"));
		expect(first.items).toHaveLength(2);
		const rest = await json(
			await history(who.app, `tool=extraction&limit=2&cursor=${first.nextCursor}`)
		);
		expect(rest.items).toHaveLength(1);
		expect(rest.nextCursor).toBeNull();
		expect((await history(who.app, `tool=transcription&cursor=${first.nextCursor}`)).status).toBe(
			400
		);

		// The page's load hands the web a first page whose cursor the list takes.
		const page = await toolRunPage(who.user._id, "extraction", { limit: 2 });
		const after = await json(
			await history(who.web, `tool=extraction&limit=2&cursor=${page.nextCursor}`)
		);
		expect(after.items.map((item: { id: string }) => item.id)).toEqual([ids[0]]);

		const detail = await json(await entry(who.web, ids[0]));
		expect(detail).toMatchObject({
			run: { id: ids[0] },
			result: { text: "# Title", name: "0.pdf", type: "application/pdf", pages: 1 },
		});
		const removed = await who.app(run.DELETE, `/api/v3/tools/runs/${ids[0]}`, {
			method: "DELETE",
			params: { id: ids[0] },
		});
		expect(removed.status).toBe(204);
		expect((await entry(who.app, ids[0])).status).toBe(404);
	});

	it("answers speech as an attachment, and its voices", async () => {
		const who = await testCaller();
		const res = await post(who.app, speech.POST, "speech", { input: "Hello" });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("audio/mpeg");
		expect(res.headers.get("content-disposition")).toContain('attachment; filename="speech.mp3"');
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
		expect(state.synthesize.mock.calls[0][0]).toMatchObject({ speed: 1, format: "mp3" });

		const list = await who.app(voices.GET, "/api/v3/tools/voices?model=tts");
		expect((await json(list)).voices).toHaveLength(1);
		state.voices.mockRejectedValueOnce(new GatewayCallFailed(403, "raw"));
		const refused = await who.app(voices.GET, "/api/v3/tools/voices?model=tts");
		expect(refused.status).toBe(403);
		expect((await json(refused)).detail).not.toContain("raw");
	});

	it("answers speech failures by code", async () => {
		const who = await testCaller();
		const code = async (failure: object) => {
			state.synthesize.mockResolvedValueOnce({ ok: false, reason: "why", ...failure });
			return (await json(await post(who.app, speech.POST, "speech", { input: "x" }))).code;
		};
		expect(await code({ status: 503, kind: "no-model" })).toBe("unavailable");
		expect(await code({ status: 413, kind: "unsupported" })).toBe("body_too_large");
		expect(await code({ status: 400, kind: "refused" })).toBe("invalid_request");
		expect(await code({ status: 400, kind: "refused", gatewayText: true })).toBe("upstream_error");
		expect(await code({ status: 504, kind: "unreachable" })).toBe("upstream_timeout");
	});
});
