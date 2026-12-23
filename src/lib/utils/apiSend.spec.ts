/** The web's upload and send over `/api/v3`, with the server scripted at `fetch`. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	postMessage,
	sendRefusalSentence,
	sendRetry,
	storedFileRefs,
	uploadAttachments,
	type SendRequest,
} from "./apiSend.ts";
import { uploadName, uploadRetry } from "./apiUpload.ts";
import { ApiV3Error } from "./apiV3.ts";
import { PARENT_NOT_FOUND_MESSAGE } from "./sendRefusals.ts";

const body: SendRequest = { mode: "send", messageId: "u", replyId: "r", text: "Hello" };
const sent = () => Response.json({ messageId: "u", replyId: "r", eventNumber: 0 }, { status: 202 });
const problem = (status: number, code: string, detail = code) =>
	Response.json({ status, code, detail }, { status });
const offline = () => {
	throw new TypeError("Failed to fetch");
};

type Call = { url: string; method: string; body: unknown; headers: Headers };
let calls: Call[];
let answers: Array<() => Response>;
const signal = new AbortController().signal;

beforeEach(() => {
	sendRetry.delaysMs = [0, 0, 0];
	uploadRetry.delaysMs = [0, 0, 0];
	calls = [];
	answers = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
		calls.push({
			url,
			method: init.method ?? "GET",
			body: init.body,
			headers: new Headers(init.headers),
		});
		return (answers.shift() ?? (() => new Response(null, { status: 204 })))();
	});
});
afterEach(() => vi.unstubAllGlobals());

const posts = () => calls.filter((call) => call.method === "POST");

describe("sending", () => {
	it.each([
		["no answer", offline],
		["a proxy's 502", () => new Response("", { status: 502 })],
		["a send still in progress", () => problem(503, "unavailable")],
	])("is repeated with the same ids after %s", async (_name, first) => {
		answers = [first, sent];

		await postMessage("c", body, { signal });

		expect(posts()).toHaveLength(2);
		expect(posts()[1].body).toBe(posts()[0].body);
	});

	it("is not repeated after a refusal", async () => {
		answers = [() => problem(409, "send_mismatch")];

		await expect(postMessage("c", body, { signal })).rejects.toMatchObject({
			code: "send_mismatch",
		});
		expect(calls).toHaveLength(1);
	});

	it("counts ids taken on a repeat as sent, and on the first attempt as a refusal", async () => {
		answers = [offline, () => problem(409, "id_in_use")];
		await postMessage("c", body, { signal });

		answers = [() => problem(409, "id_in_use")];
		await expect(postMessage("c", body, { signal })).rejects.toMatchObject({ code: "id_in_use" });
	});

	it("looks for the reply before it gives up", async () => {
		answers = [offline, offline, offline, offline, () => Response.json({ items: [{}] })];
		await postMessage("c", body, { signal });
		expect(calls.at(-1)?.url).toBe("/api/v3/conversations/c/messages?leaf=r&limit=1");

		answers = [offline, offline, offline, offline, () => problem(404, "not_found")];
		await expect(postMessage("c", body, { signal })).rejects.toThrow("Failed to fetch");
	});

	it("is not repeated once a Stop asked for it", async () => {
		answers = [offline, () => problem(404, "not_found")];

		await expect(postMessage("c", body, { signal, again: () => false })).rejects.toThrow();
		expect(posts()).toHaveLength(1);
	});

	it("says what the server said, and for a missing parent what the page always said", () => {
		const refusal = (status: number, code: string, detail: string) =>
			new ApiV3Error(status, { code, detail }, "");
		expect(sendRefusalSentence(refusal(429, "rate_limited", "Slow down."))).toBe("Slow down.");
		expect(sendRefusalSentence(refusal(404, "message_not_found", "No such message."))).toBe(
			PARENT_NOT_FOUND_MESSAGE
		);
		expect(sendRefusalSentence(new ApiV3Error(500, null, "Internal Server Error"))).toContain(
			"500"
		);
	});
});

const file = (size: number, name = "a.txt", type = "text/plain") =>
	new File([new Uint8Array(size)], name, { type });
const created = (id: string) => () =>
	new Response(null, { status: 201, headers: { location: `/api/v3/uploads/${id}` } });

describe("uploading", () => {
	it("sends the name, type and bytes over tus", async () => {
		answers = [created("one")];

		expect(await uploadAttachments([file(3, "é.txt")], signal)).toEqual(["one"]);

		expect(calls.map((call) => [call.method, call.url])).toEqual([
			["POST", "/api/v3/uploads"],
			["PATCH", "/api/v3/uploads/one"],
		]);
		expect(calls[0].headers.get("upload-length")).toBe("3");
		expect(calls[0].headers.get("upload-metadata")).toMatch(
			/^filename w6kudHh0,filetype dGV4dC9wbGFpbg==,batch [\w+/=]+$/
		);
		expect(calls[1].headers.get("upload-offset")).toBe("0");
	});

	it("names one batch for the files of a message, and another for the next", async () => {
		answers = [created("one"), created("two")];
		await uploadAttachments([file(1), file(1)], signal);
		answers = [created("three")];
		await uploadAttachments([file(1)], signal);

		const [first, second, next] = calls
			.filter((call) => call.method === "POST")
			.map((call) => atob(call.headers.get("upload-metadata")?.split("batch ")[1] ?? ""));
		expect(first).toMatch(/^[0-9a-f-]{36}$/);
		expect(second).toBe(first);
		expect(next).not.toBe(first);
	});

	it("leaves out empty files", async () => {
		expect(await uploadAttachments([file(0)], signal)).toEqual([]);
		expect(calls).toEqual([]);
	});

	it("goes on from where the server has it after a lost connection", async () => {
		answers = [
			created("one"),
			offline,
			() => new Response(null, { status: 200, headers: { "upload-offset": "2" } }),
		];

		await uploadAttachments([file(5)], signal);

		const last = calls.at(-1);
		expect(last?.headers.get("upload-offset")).toBe("2");
		expect((last?.body as Blob).size).toBe(3);
	});

	it("shows why a file was refused, and drops what did go up", async () => {
		answers = [
			created("one"),
			created("two"),
			() => new Response(null, { status: 204 }),
			() => problem(415, "unsupported_file_type", "Not a file it takes."),
		];

		await expect(uploadAttachments([file(1), file(2)], signal)).rejects.toThrow(
			"Not a file it takes."
		);

		const dropped = calls.filter((call) => call.method === "DELETE").map((call) => call.url);
		expect(dropped.sort()).toEqual(["/api/v3/uploads/one", "/api/v3/uploads/two"]);
	});

	it("refuses too large a file, or too much at once, before anything goes up", async () => {
		const big = { name: "big.bin", size: 31 * 1024 * 1024, type: "text/plain" } as File;
		await expect(uploadAttachments([big], signal)).rejects.toThrow(
			"big.bin is too large: files are limited to 30 MB."
		);
		const many = Array.from({ length: 4 }, () => ({ ...big, size: 25 * 1024 * 1024 }) as File);
		await expect(uploadAttachments(many, signal)).rejects.toThrow(
			"The attachments are too large together"
		);
		expect(calls).toEqual([]);
	});

	it("shortens a name past what the server takes, keeping the extension", () => {
		const name = uploadName(`${"a".repeat(300)}.pdf`);
		expect([name.length, name.endsWith(".pdf")]).toEqual([255, true]);
		expect(uploadName("a\nb")).toBe("a b");
	});
});

describe("the files an edit keeps", () => {
	it("are named by their ids, leaving out what is no longer kept", async () => {
		answers = [
			() =>
				Response.json({
					items: [{ files: [{ fileId: "f", versionId: "v" }, { name: "gone" }] }],
				}),
		];

		expect(await storedFileRefs("c", "u", signal)).toEqual([{ fileId: "f", versionId: "v" }]);
	});

	it("of a message the server does not hold ask for a new reading of the chat", async () => {
		answers = [() => problem(404, "not_found")];

		await expect(storedFileRefs("c", "u", signal)).rejects.toMatchObject({
			code: "message_not_found",
		});
	});
});

const txt = (name: string) => new File(["x"], name, { type: "text/plain" });
const madeUpload = (id: string) =>
	new Response(null, { status: 201, headers: { location: `/api/v3/uploads/${id}` } });
const removed = () =>
	calls.filter((call) => call.method === "DELETE").map((call) => call.url.split("/").pop());

describe("the files of one message", () => {
	it("are counted before anything goes up", async () => {
		const files = Array.from({ length: 501 }, (_, i) => txt(`${i}.txt`));

		await expect(uploadAttachments(files, signal)).rejects.toThrow(
			"A message takes up to 500 files."
		);
		expect(calls).toEqual([]);
	});

	it("stop going up at the first refusal, which shows at once", async () => {
		let dropped = false;
		vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
			const method = init.method ?? "GET";
			calls.push({ url, method, body: init.body, headers: new Headers(init.headers) });
			if (method === "POST") return madeUpload(`up${posts().length}`);
			if (url.endsWith("/up1")) {
				if (method !== "PATCH") return new Response(null, { status: 204 });
				return problem(415, "unsupported_file_type", "Not a file it takes.");
			}
			if (method !== "PATCH") return new Response(null, { status: 204 });
			// This one would take for ever.
			return new Promise<Response>((_, reject) =>
				init.signal?.addEventListener("abort", () => {
					dropped = true;
					reject(new DOMException("aborted", "AbortError"));
				})
			);
		});

		await expect(uploadAttachments([txt("a"), txt("b")], signal)).rejects.toThrow(
			"Not a file it takes."
		);
		expect(dropped).toBe(true);
		await vi.waitFor(() => expect(removed()).toContain("up2"));
	});

	it("leave nothing behind when cancelled before their creation is answered", async () => {
		let answer: (response: Response) => void = () => {};
		answers = [() => new Promise<Response>((resolve) => (answer = resolve)) as never];
		const stop = new AbortController();
		const going = uploadAttachments([txt("a")], stop.signal);
		await vi.waitFor(() => expect(posts()).toHaveLength(1));

		stop.abort();
		await expect(going).rejects.toMatchObject({ name: "AbortError" });
		answer(madeUpload("late"));

		await vi.waitFor(() => expect(removed()).toEqual(["late"]));
	});
});
