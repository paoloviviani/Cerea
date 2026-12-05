import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	transcribe: vi.fn(),
	resolve: vi.fn(),
	cache: new Map<string, unknown>(),
}));

vi.mock("$lib/server/transcription", () => ({
	transcribeAudio: mocks.transcribe,
	resolveTranscriptionModel: mocks.resolve,
}));
vi.mock("$lib/server/files/transcriptCache", () => ({
	getCachedTranscript: async (c: string, sha: string, m: string, l?: string) =>
		mocks.cache.get(`${c}|${sha}|${m}|${l ?? ""}`) ?? null,
	putCachedTranscript: async (
		c: string,
		sha: string,
		m: string,
		l: string | undefined,
		v: unknown
	) => {
		mocks.cache.set(`${c}|${sha}|${m}|${l ?? ""}`, v);
	},
	getOwnerTranscript: async (o: string, sha: string, m: string, l?: string) =>
		mocks.cache.get(`owner:${o}|${sha}|${m}|${l ?? ""}`) ?? null,
	putOwnerTranscript: async (
		o: string,
		sha: string,
		m: string,
		l: string | undefined,
		v: unknown
	) => {
		mocks.cache.set(`owner:${o}|${sha}|${m}|${l ?? ""}`, v);
	},
}));
vi.mock("$lib/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { transcribeFileForUser, classifyMedia } = await import("./transcribeFile");

/** A minimal RIFF/WAVE header: what the bytes sniff as WAV. */
function wav(extra = 64): Uint8Array {
	const b = Buffer.alloc(44 + extra);
	b.write("RIFF", 0, "latin1");
	b.writeUInt32LE(36 + extra, 4);
	b.write("WAVEfmt ", 8, "latin1");
	b.writeUInt32LE(16, 16);
	b.writeUInt16LE(1, 20);
	b.writeUInt16LE(1, 22);
	b.writeUInt32LE(8000, 24);
	b.writeUInt32LE(16000, 28);
	b.writeUInt16LE(2, 32);
	b.writeUInt16LE(16, 34);
	b.write("data", 36, "latin1");
	b.writeUInt32LE(extra, 40);
	return new Uint8Array(b);
}

/** An MP4 with an ftyp box and a track handler of the given kind. */
function mp4(kind: "vide" | "soun"): Uint8Array {
	const ftyp = Buffer.alloc(24);
	ftyp.writeUInt32BE(24, 0);
	ftyp.write("ftyp", 4, "latin1");
	ftyp.write("isom", 8, "latin1");
	ftyp.write("isomiso2", 16, "latin1");
	const hdlr = Buffer.alloc(40);
	hdlr.writeUInt32BE(40, 0);
	hdlr.write("hdlr", 4, "latin1");
	hdlr.write(kind, 16, "latin1");
	return new Uint8Array(Buffer.concat([ftyp, hdlr]));
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.cache.clear();
	mocks.resolve.mockResolvedValue({ model: "whisper-1", source: "first-available" });
	mocks.transcribe.mockResolvedValue({
		ok: true,
		text: "hello there",
		model: "whisper-1",
		language: "en",
		durationSeconds: 12,
	});
});

describe("classifyMedia", () => {
	it("names audio by its bytes and renames the file to the proven extension", async () => {
		expect(await classifyMedia(wav(), "talk.bin")).toEqual({
			mime: "audio/wav",
			filename: "talk.wav",
			video: false,
		});
	});

	it("takes a video container as it is, and refuses what is neither", async () => {
		const video = await classifyMedia(mp4("vide"), "clip.dat");
		expect(video).toMatchObject({ mime: "video/mp4", video: true });
		expect(video?.filename).toMatch(/^clip\.(mp4|m4v)$/);
		expect(await classifyMedia(new Uint8Array(Buffer.from("just some text")), "a.mp3")).toBeNull();
	});
});

describe("transcribeFileForUser", () => {
	it("sends the file as the user with the resolved model and returns text, language, duration", async () => {
		const out = await transcribeFileForUser({
			token: "tok",
			bytes: wav(),
			name: "talk.wav",
			language: "en",
			billHeaders: { "x-bill": "org" },
		});
		expect(out).toMatchObject({
			ok: true,
			text: "hello there",
			language: "en",
			durationSeconds: 12,
			model: "whisper-1",
			cached: false,
		});
		expect(mocks.resolve).toHaveBeenCalledWith("tok");
		const call = mocks.transcribe.mock.calls[0][0];
		expect(call).toMatchObject({
			token: "tok",
			model: "whisper-1",
			mime: "audio/wav",
			filename: "talk.wav",
			language: "en",
			billHeaders: { "x-bill": "org" },
		});
	});

	it("uses a model it is given without resolving one", async () => {
		await transcribeFileForUser({ token: "t", bytes: wav(), name: "a.wav", model: "m2" });
		expect(mocks.resolve).not.toHaveBeenCalled();
		expect(mocks.transcribe.mock.calls[0][0].model).toBe("m2");
	});

	it("sends a video container with the video's own type", async () => {
		await transcribeFileForUser({ token: "t", bytes: mp4("vide"), name: "clip.mp4" });
		expect(mocks.transcribe.mock.calls[0][0].mime).toBe("video/mp4");
	});

	it("keeps the transcript per conversation and does not pay twice", async () => {
		const input = { token: "t", bytes: wav(), name: "a.wav", cacheConversationId: "c1" };
		const first = await transcribeFileForUser(input);
		const second = await transcribeFileForUser(input);
		expect(first).toMatchObject({ ok: true, cached: false });
		expect(second).toMatchObject({ ok: true, cached: true, text: "hello there", language: "en" });
		expect(mocks.transcribe).toHaveBeenCalledTimes(1);
		// Another language is another transcript.
		await transcribeFileForUser({ ...input, language: "fr" });
		expect(mocks.transcribe).toHaveBeenCalledTimes(2);
	});

	it("does not cache without a conversation", async () => {
		const input = { token: "t", bytes: wav(), name: "a.wav" };
		await transcribeFileForUser(input);
		await transcribeFileForUser(input);
		expect(mocks.transcribe).toHaveBeenCalledTimes(2);
	});

	it("refuses a file over the cap before anything is sent", async () => {
		const out = await transcribeFileForUser({
			token: "t",
			bytes: wav(),
			name: "long.wav",
			maxBytes: 10,
		});
		expect(out).toMatchObject({ ok: false, kind: "unsupported", status: 413 });
		expect(mocks.transcribe).not.toHaveBeenCalled();
	});

	it("refuses an unsupported type, naming what is supported", async () => {
		const out = await transcribeFileForUser({
			token: "t",
			bytes: new Uint8Array(Buffer.from("%PDF-1.4 hello")),
			name: "doc.mp3",
		});
		expect(out).toMatchObject({ ok: false, kind: "unsupported", status: 415 });
		expect(out.ok === false && out.reason).toContain("Supported:");
		expect(mocks.transcribe).not.toHaveBeenCalled();
	});

	it("fails without a credential, and without a model", async () => {
		expect(
			await transcribeFileForUser({ token: undefined, bytes: wav(), name: "a.wav" })
		).toMatchObject({
			ok: false,
			kind: "no-credential",
		});
		mocks.resolve.mockResolvedValue({ model: null, source: "none" });
		expect(await transcribeFileForUser({ token: "t", bytes: wav(), name: "a.wav" })).toMatchObject({
			ok: false,
			kind: "no-reader",
		});
		expect(mocks.transcribe).not.toHaveBeenCalled();
	});

	it("passes a gateway failure through, and calls silence a failure that is not cached", async () => {
		mocks.transcribe.mockResolvedValueOnce({
			ok: false,
			kind: "unreachable",
			status: 502,
			reason: "The transcription service could not be reached.",
		});
		const failed = await transcribeFileForUser({
			token: "t",
			bytes: wav(),
			name: "a.wav",
			cacheConversationId: "c",
		});
		expect(failed).toMatchObject({ ok: false, kind: "unreachable", status: 502 });
		mocks.transcribe.mockResolvedValueOnce({ ok: true, text: "", model: "whisper-1" });
		const silent = await transcribeFileForUser({
			token: "t",
			bytes: wav(),
			name: "a.wav",
			cacheConversationId: "c",
		});
		expect(silent).toMatchObject({ ok: false, kind: "empty" });
		expect(mocks.cache.size).toBe(0);
	});
});

describe("transcribeFileForUser with an owner cache (standalone tool)", () => {
	it("pays once for the same file, model and language, then answers from the cache", async () => {
		const input = { token: "tok", bytes: wav(), name: "a.wav", cacheOwnerId: "u1" };
		const first = await transcribeFileForUser(input);
		expect(first).toMatchObject({ ok: true, cached: false, text: "hello there" });
		const again = await transcribeFileForUser(input);
		expect(again).toMatchObject({ ok: true, cached: true, text: "hello there" });
		expect(mocks.transcribe).toHaveBeenCalledTimes(1);
	});

	it("does not share an entry across users, languages or models", async () => {
		const bytes = wav();
		await transcribeFileForUser({ token: "t", bytes, name: "a.wav", cacheOwnerId: "u1" });
		await transcribeFileForUser({ token: "t", bytes, name: "a.wav", cacheOwnerId: "u2" });
		await transcribeFileForUser({
			token: "t",
			bytes,
			name: "a.wav",
			cacheOwnerId: "u1",
			language: "it",
		});
		await transcribeFileForUser({
			token: "t",
			bytes,
			name: "a.wav",
			cacheOwnerId: "u1",
			model: "other",
		});
		expect(mocks.transcribe).toHaveBeenCalledTimes(4);
	});

	it("does not cache a failure", async () => {
		mocks.transcribe.mockResolvedValueOnce({
			ok: false,
			kind: "unreachable",
			reason: "down",
			status: 502,
		});
		const input = { token: "t", bytes: wav(), name: "a.wav", cacheOwnerId: "u1" };
		expect(await transcribeFileForUser(input)).toMatchObject({ ok: false, reason: "down" });
		expect(await transcribeFileForUser(input)).toMatchObject({ ok: true, cached: false });
	});
});
