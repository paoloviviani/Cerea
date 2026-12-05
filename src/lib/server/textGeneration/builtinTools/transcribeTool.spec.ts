import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const mocks = vi.hoisted(() => ({
	find: vi.fn(),
	listing: vi.fn(),
	download: vi.fn(),
	postForm: vi.fn(),
	cache: new Map<string, unknown>(),
}));

vi.mock("./conversationFiles", async (importOriginal) => ({
	...(await importOriginal<typeof import("./conversationFiles")>()),
	findConversationFile: mocks.find,
	listFileVersions: mocks.listing,
	branchOfCall: async () => undefined,
}));
vi.mock("$lib/server/files/downloadFile", () => ({ downloadFile: mocks.download }));
vi.mock("$lib/server/config", () => ({
	config: new Proxy({ get: () => "" } as Record<string, unknown>, {
		get: (target, key: string) => (key === "get" ? target.get : undefined),
	}),
}));
vi.mock("$lib/server/database", () => ({ collections: {} }));
vi.mock("$lib/server/gatewayServer", async () => {
	class GatewayCallFailed extends Error {
		constructor(
			readonly status: number,
			message: string
		) {
			super(message);
		}
	}
	class GatewayTimeout extends GatewayCallFailed {
		constructor() {
			super(504, "timeout");
		}
	}
	return { gateway: { get: vi.fn(), postForm: mocks.postForm }, GatewayCallFailed, GatewayTimeout };
});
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
}));
vi.mock("$lib/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { GatewayCallFailed } = await import("$lib/server/gatewayServer");
const {
	createTranscribeBuiltin,
	TRANSCRIBE_TOOL_NAME,
	TRANSCRIBE_MAX_CHARS,
	MAX_TRANSCRIBE_CALLS_PER_TURN,
} = await import("./transcribeTool");
const { getEnabledBuiltinTools } = await import("./index");
const { EXTERNAL_BUILTIN_TOOLS } = await import("../untrusted");

const conversationId = new ObjectId();
const ctx = () => ({ uuid: "u", toolCallId: "c", conversationId });

function wav(extra = 64): Buffer {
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
	return b;
}

function audio(overrides: Record<string, unknown> = {}) {
	return {
		ok: true,
		name: "talk.wav",
		bytes: wav(),
		sha256: "abc",
		mime: "audio/wav",
		origin: "output",
		version: 1,
		versionCount: 1,
		currentVersion: 1,
		tool: "sandbox",
		...overrides,
	};
}

const tool = (params: Record<string, unknown> = {}) =>
	createTranscribeBuiltin({ token: "tok", model: "whisper-1", ...params })[0];
const run = (args: Record<string, unknown>, t = tool()) => t.execute(args, ctx());
const text = (r: Awaited<ReturnType<typeof run>>) => ("resultText" in r ? r.resultText : "");
const err = (r: Awaited<ReturnType<typeof run>>) => ("error" in r ? r.error : "");

beforeEach(() => {
	for (const m of [mocks.find, mocks.listing, mocks.download, mocks.postForm]) m.mockReset();
	mocks.cache.clear();
	mocks.listing.mockResolvedValue(undefined);
	mocks.find.mockResolvedValue(audio());
	mocks.postForm.mockResolvedValue({
		text: "good morning everyone",
		language: "en",
		duration: 95,
	});
});

describe("transcribe: registration", () => {
	const names = (extra: Partial<Parameters<typeof getEnabledBuiltinTools>[0]>) =>
		getEnabledBuiltinTools({ conv: { _id: new ObjectId() }, ...extra }).map((t) => t.name);

	it("is offered only where a transcription model resolved and the model calls tools", () => {
		expect(names({ toolsEnabled: true, transcribe: { token: "t", model: "m" } })).toContain(
			TRANSCRIBE_TOOL_NAME
		);
		expect(names({ toolsEnabled: true })).not.toContain(TRANSCRIBE_TOOL_NAME);
		expect(names({ transcribe: { token: "t", model: "m" } })).not.toContain(TRANSCRIBE_TOOL_NAME);
	});

	it("is outside content: a transcript is whatever was said", () => {
		expect(EXTERNAL_BUILTIN_TOOLS.has("transcribe")).toBe(true);
	});

	it("says what it takes, that it is billed, and that it wants a file name not a URL", () => {
		const description = tool().definition.function.description ?? "";
		expect(description).toMatch(/billed per minute/);
		expect(description).toMatch(/not a URL/);
		expect(description).toMatch(/25 MB/);
	});
});

describe("transcribe: a file of the conversation", () => {
	it("sends the file to the gateway as multipart and returns the text, language and duration", async () => {
		const r = await run({ file: "/mnt/data/talk.wav", language: "en" });
		expect(mocks.find.mock.calls[0][1]).toBe("/mnt/data/talk.wav");
		expect(mocks.postForm).toHaveBeenCalledTimes(1);
		const [token, path, form, options] = mocks.postForm.mock.calls[0];
		expect(token).toBe("tok");
		expect(path).toBe("audio/transcriptions");
		expect(form).toBeInstanceOf(FormData);
		expect(form.get("model")).toBe("whisper-1");
		expect(form.get("response_format")).toBe("verbose_json");
		expect(form.get("language")).toBe("en");
		const sent = form.get("file") as File;
		expect(sent.name).toBe("talk.wav");
		expect(sent.type).toBe("audio/wav");
		expect(options.headers).toBeUndefined();
		expect(text(r)).toContain("good morning everyone");
		expect(text(r)).toContain("language en");
		expect(text(r)).toContain("duration 1:35");
		expect(text(r)).toContain("billed per minute");
	});

	it("passes the turn's bill-to headers to the call", async () => {
		await run({ file: "talk.wav" }, tool({ billHeaders: { "x-bill-to": "org" } }));
		expect(mocks.postForm.mock.calls[0][3].headers).toEqual({ "x-bill-to": "org" });
	});

	it("reads a fetched or sandbox output the same way (prefers the newest, a version may be asked for)", async () => {
		mocks.find.mockResolvedValue(
			audio({ origin: "output", tool: "web_fetch", version: 2, currentVersion: 3 })
		);
		const r = await run({ file: "talk.wav", version: 2 });
		expect(mocks.find.mock.calls[0][2]).toMatchObject({ prefer: "output", version: 2 });
		expect(text(r)).toContain("talk.wav (version 2)");
	});

	it("keeps the transcript: asking again for the same bytes makes no second call", async () => {
		const t = tool();
		await run({ file: "talk.wav" }, t);
		const again = await run({ file: "talk.wav" }, t);
		expect(mocks.postForm).toHaveBeenCalledTimes(1);
		expect(text(again)).toContain("already transcribed, no new call");
		expect(text(again)).toContain("good morning everyone");
	});

	it("returns an attachment's upload-time transcript with no call", async () => {
		mocks.find.mockResolvedValue(audio({ origin: "attachment", tool: "attachment" }));
		mocks.listing.mockResolvedValue({
			attachment: {
				file: {
					name: "talk.wav",
					value: "abc",
					extracted: { value: "ex1" },
					audio: { language: "fr", durationSeconds: 61 },
				},
			},
		});
		mocks.download.mockResolvedValue({
			value: Buffer.from("bonjour tout le monde").toString("base64"),
		});
		const r = await run({ file: "talk.wav" });
		expect(mocks.postForm).not.toHaveBeenCalled();
		expect(text(r)).toContain("bonjour tout le monde");
		expect(text(r)).toContain("language fr");
		expect(text(r)).toContain("transcribed when it was uploaded");
	});

	it("transcribes an attachment whose upload had no transcript", async () => {
		mocks.find.mockResolvedValue(audio({ origin: "attachment", tool: "attachment" }));
		mocks.listing.mockResolvedValue({ attachment: { file: { name: "talk.wav", value: "abc" } } });
		const r = await run({ file: "talk.wav" });
		expect(mocks.postForm).toHaveBeenCalledTimes(1);
		expect(text(r)).toContain("good morning everyone");
	});

	it("cuts a long transcript, and offset continues", async () => {
		const long = "word ".repeat(TRANSCRIBE_MAX_CHARS / 4);
		mocks.postForm.mockResolvedValue({ text: long });
		const t = tool();
		const first = await run({ file: "talk.wav" }, t);
		expect(text(first)).toMatch(/Cut at character 60000 of \d+: call again with offset 60000/);
		const rest = await run({ file: "talk.wav", offset: 60_000 }, t);
		expect(text(rest)).not.toMatch(/Cut at/);
		expect(mocks.postForm).toHaveBeenCalledTimes(1);
		expect(err(await run({ file: "talk.wav", offset: 10_000_000 }, t))).toMatch(/nothing from/);
	});
});

describe("transcribe: refusals and failures", () => {
	it("refuses a URL and says to download it in the sandbox", async () => {
		const r = await run({ file: "https://example.com/a.mp3" });
		expect(err(r)).toMatch(/not a URL/);
		expect(mocks.find).not.toHaveBeenCalled();
	});

	it("needs a file name, a sane offset and a conversation", async () => {
		expect(err(await run({}))).toMatch(/Give `file`/);
		expect(err(await run({ file: "a.wav", offset: -1 }))).toMatch(/offset/);
		expect(err(await tool().execute({ file: "a.wav" }, { uuid: "u", toolCallId: "c" }))).toMatch(
			/no conversation/
		);
	});

	it("passes on a missing file's own message", async () => {
		mocks.find.mockResolvedValue({
			ok: false,
			error: 'No file named "x.mp3" in this conversation.',
		});
		expect(err(await run({ file: "x.mp3" }))).toMatch(/No file named/);
		expect(mocks.postForm).not.toHaveBeenCalled();
	});

	it("refuses a file that is too large, before sending", async () => {
		mocks.find.mockResolvedValue(
			audio({ bytes: Buffer.concat([wav(), Buffer.alloc(26 * 1024 * 1024)]) })
		);
		const r = await run({ file: "talk.wav" });
		expect(err(r)).toMatch(/limited to 25 MB/);
		expect(err(r)).toMatch(/Do not retry/);
		expect(mocks.postForm).not.toHaveBeenCalled();
	});

	it("refuses a file that is not a recording", async () => {
		mocks.find.mockResolvedValue(audio({ name: "notes.mp3", bytes: Buffer.from("plain words") }));
		const r = await run({ file: "notes.mp3" });
		expect(err(r)).toMatch(/not a recording the transcription model takes/);
		expect(err(r)).toMatch(/Supported: MP3/);
		expect(mocks.postForm).not.toHaveBeenCalled();
	});

	it("explains a refused model, an unreachable service and silence, and does not cache a failure", async () => {
		mocks.postForm.mockRejectedValueOnce(new GatewayCallFailed(403, "forbidden"));
		expect(err(await run({ file: "talk.wav" }))).toMatch(/isn't available to your groups/);
		mocks.postForm.mockRejectedValueOnce(new GatewayCallFailed(503, "down"));
		const down = err(await run({ file: "talk.wav" }));
		expect(down).toMatch(/unavailable right now/);
		expect(down).toMatch(/do not loop/);
		mocks.postForm.mockResolvedValueOnce({ text: "..." });
		expect(err(await run({ file: "talk.wav" }))).toMatch(/No speech was found/);
		mocks.postForm.mockResolvedValueOnce({ text: "finally" });
		expect(text(await run({ file: "talk.wav" }))).toContain("finally");
	});

	it("has no sign-in to call with: says so, sends nothing", async () => {
		const r = await run({ file: "talk.wav" }, tool({ token: undefined }));
		expect(err(r)).toMatch(/sign-in is incomplete/);
		expect(mocks.postForm).not.toHaveBeenCalled();
	});

	it("stops after the turn's call limit", async () => {
		const t = tool();
		for (let i = 0; i < MAX_TRANSCRIBE_CALLS_PER_TURN; i += 1) await run({ file: "talk.wav" }, t);
		expect(err(await run({ file: "talk.wav" }, t))).toMatch(/limit of/);
	});
});
