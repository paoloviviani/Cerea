/**
 * `web_fetch` on a picture's address: the bytes become a file of the chat, under a name the other
 * file tools take. Real conversation and deliverable stores; only the network is replaced.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import sharp from "sharp";
import { collections, ready } from "#lib/server/database.ts";
import { sha256Hex } from "#lib/server/webFetchCache.ts";
import { deleteConversationDeliverables } from "#lib/server/execution/deliverables.ts";
import { MessageCodeExecutionUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { BuiltinToolContext, BuiltinToolResult } from "./types";

const fetchPage = vi.fn();
vi.mock("#lib/server/fetching/index.ts", () => ({ fetchPage }));

const { createWebFetchBuiltin } = await import("./webFetchTool");
const { pictureStem } = await import("./fetchedPicture");
const { fetchForStorage } = await import("./fetchForStorage");
const { findConversationFile } = await import("./conversationFiles");

beforeAll(async () => {
	await ready;
});

let conversations: ObjectId[] = [];
beforeEach(() => {
	fetchPage.mockReset();
});
afterEach(async () => {
	await deleteConversationDeliverables(conversations);
	await collections.conversations.deleteMany({ _id: { $in: conversations } });
	await collections.webFetchCache.deleteMany({ conversationId: { $in: conversations } });
	conversations = [];
});

const paint = (color: string, format: "jpeg" | "webp" = "jpeg") =>
	sharp({ create: { width: 40, height: 30, channels: 3, background: color } })
		.toFormat(format)
		.toBuffer();

/** Serves each address its picture, as `fetchPage` hands one over. */
function serve(pictures: Record<string, { bytes: Buffer; mime?: string; ext?: string }>) {
	fetchPage.mockImplementation(async (url: string) => {
		const { bytes, mime = "image/jpeg", ext = "jpg" } = pictures[url];
		return {
			url,
			title: null,
			content: "",
			contentType: mime,
			backend: "direct",
			extracted: false,
			picture: { bytes: new Uint8Array(bytes).buffer, mime, ext },
		};
	});
}

async function chat(...answers: string[]) {
	const conversationId = new ObjectId();
	conversations.push(conversationId);
	await collections.conversations.insertOne({
		_id: conversationId,
		title: "t",
		model: "m",
		sessionId: "s",
		messages: answers.map((id, i) => ({
			id,
			from: "assistant",
			content: "",
			oneVersionPerTurn: true,
			ancestors: answers.slice(0, i),
			children: answers.slice(i + 1, i + 2),
		})),
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	const ctx = (messageId: string): BuiltinToolContext => ({
		uuid: "u",
		toolCallId: "t",
		conversationId,
		messageId,
	});
	return { conversationId, ctx };
}

const fetcher = (urls: string[], conversationId?: ObjectId) =>
	createWebFetchBuiltin({
		allowedUrls: new Set(urls),
		...(conversationId ? { persist: { conversationId } } : {}),
	});
const textOf = (result: BuiltinToolResult) => {
	if (!("resultText" in result)) throw new Error(JSON.stringify(result));
	return result.resultText;
};

describe("web_fetch on a picture", () => {
	it("gets a listed one without approval, plainly, and does not clear where it redirected to", async () => {
		const { ctx } = await chat("m1");
		const url = "https://a.test/dough.jpg";
		const bytes = await paint("red");
		fetchPage.mockResolvedValue({
			url: "https://elsewhere.test/private",
			title: null,
			content: "",
			contentType: "image/jpeg",
			backend: "direct",
			extracted: false,
			picture: { bytes: new Uint8Array(bytes).buffer, mime: "image/jpeg", ext: "jpg" },
		});
		const allowedUrls = new Set<string>();
		const result = await createWebFetchBuiltin({
			allowedUrls,
			listedPictures: new Set([url]),
			renderAvailable: true,
		}).execute({ url, render: true }, ctx("m1"));
		expect(textOf(result as BuiltinToolResult)).toContain("now a file of this conversation");
		expect(fetchPage).toHaveBeenCalledWith(url, { directOnly: true });
		expect([...allowedUrls]).toEqual([]);
	});

	it("keeps the bytes unchanged as a file of the chat, names it, and lists it on the message", async () => {
		const url = "https://a.test/up/Biscotti%20di%20frolla.jpg?w=800";
		const bytes = await paint("red");
		serve({ [url]: { bytes } });
		const { conversationId, ctx } = await chat("a1");

		const result = await fetcher([url], conversationId).execute({ url }, ctx("a1"));

		expect(textOf(result)).toContain("Biscotti-di-frolla.jpg (40 x 30 px, 1 KB)");
		expect(result).toMatchObject({
			extraUpdates: [
				{
					type: MessageUpdateType.CodeExecution,
					subtype: MessageCodeExecutionUpdateType.Outputs,
					files: [{ name: "Biscotti-di-frolla.jpg", size: bytes.byteLength }],
				},
			],
		});
		const file = await findConversationFile(conversationId, "/mnt/data/Biscotti-di-frolla.jpg", {
			prefer: "output",
		});
		expect(file).toMatchObject({ ok: true, mime: "image/jpeg", tool: "web_fetch" });
		expect(file.ok && file.bytes.equals(bytes)).toBe(true);
		// Never kept as a page's text.
		expect(await collections.webFetchCache.countDocuments({ conversationId })).toBe(0);
	});

	it("gives two pictures of one name two files, also when they are fetched together", async () => {
		const urls = ["https://a.test/photo.jpg", "https://b.test/photo.jpg", "https://c.test/p.jpg"];
		serve({
			[urls[0]]: { bytes: await paint("red") },
			[urls[1]]: { bytes: await paint("blue") },
			[urls[2]]: { bytes: await paint("green") },
		});
		const { conversationId, ctx } = await chat("a1", "a2");
		const tool = fetcher(urls);
		const texts = await Promise.all(
			urls.map(async (url) => textOf(await tool.execute({ url }, ctx("a1"))))
		);
		// Which of the two comes first is chance.
		const nameIn = (text: string) => /file of this conversation: (\S+)/.exec(text)?.[1] ?? "";
		const names = texts.map(nameIn);
		expect(names.slice(0, 2).sort()).toEqual(["photo-2.jpg", "photo.jpg"]);
		expect(names[2]).toBe("p.jpg");

		// A later answer that fetches the second again gets the file it already is.
		const again = await fetcher(urls).execute({ url: urls[1] }, ctx("a2"));
		expect(nameIn(textOf(again))).toBe(names[1]);
		expect(await collections.codeExecutionOutputs.countDocuments({ conversationId })).toBe(3);
	});

	it("keeps a picture the user attached only in another branch, and not one attached in this one", async () => {
		const url = "https://a.test/photo.jpg";
		const bytes = await paint("red");
		serve({ [url]: { bytes } });
		const { conversationId } = await chat();
		const value = sha256Hex(new Uint8Array(bytes).buffer);
		const file = { type: "hash", name: "photo.jpg", mime: "image/jpeg", value };
		const message = (id: string, from: string, ancestors: string[], files?: unknown[]) => ({
			id,
			from,
			content: "",
			ancestors,
			children: [],
			createdAt: new Date(),
			...(files ? { files } : {}),
		});
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{
				$set: {
					messages: [
						message("u1", "user", [], [file]),
						message("a1", "assistant", ["u1"]),
						message("u2", "user", []),
						message("a2", "assistant", ["u2"]),
					],
				} as never,
			}
		);
		const fetchFor = async (messageId: string) =>
			fetcher([url]).execute({ url }, { uuid: "u", toolCallId: "t", conversationId, messageId });
		const stored = () => collections.codeExecutionOutputs.countDocuments({ conversationId });

		expect(textOf(await fetchFor("a1"))).toContain("photo.jpg (");
		expect(await stored()).toBe(0);

		expect(textOf(await fetchFor("a2"))).toContain("photo.jpg (");
		expect(await stored()).toBe(1);
		const branch = new Set(["u2", "a2"]);
		expect(await findConversationFile(conversationId, "photo.jpg", { branch })).toMatchObject({
			ok: true,
		});
	});

	it("names the file after what the bytes are, not after the address", async () => {
		const url = "https://a.test/photo.jpg";
		serve({ [url]: { bytes: await paint("red", "webp"), mime: "image/webp", ext: "webp" } });
		const { ctx } = await chat("a1");
		expect(textOf(await fetcher([url]).execute({ url }, ctx("a1")))).toContain("photo.webp");
	});

	it("does not fetch or store again within the turn", async () => {
		const url = "https://a.test/photo.jpg";
		serve({ [url]: { bytes: await paint("red") } });
		const { ctx } = await chat("a1");
		const tool = fetcher([url]);
		const first = await tool.execute({ url }, ctx("a1"));
		const second = await tool.execute({ url }, ctx("a1"));
		expect(textOf(second)).toBe(textOf(first));
		expect(second).not.toHaveProperty("extraUpdates");
		expect(fetchPage).toHaveBeenCalledTimes(1);
	});

	it("refuses a picture that cannot be opened, and one with no chat to keep it in", async () => {
		const url = "https://a.test/photo.jpg";
		serve({ [url]: { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]) } });
		const { conversationId, ctx } = await chat("a1");
		expect(await fetcher([url]).execute({ url }, ctx("a1"))).toEqual({
			error: "This address answered with a picture that cannot be opened.",
		});
		expect(await collections.codeExecutionOutputs.countDocuments({ conversationId })).toBe(0);

		serve({ [url]: { bytes: await paint("red") } });
		expect(await fetcher([url]).execute({ url }, { uuid: "u", toolCallId: "t" })).toEqual({
			error: expect.stringContaining("no chat here to keep it in"),
		});
	});

	it("still needs the address to be supplied or approved", async () => {
		const { ctx } = await chat("a1");
		expect(
			await fetcher([]).execute({ url: "https://a.test/photo.jpg" }, ctx("a1"))
		).toHaveProperty("error");
		expect(fetchPage).not.toHaveBeenCalled();
	});

	it("is not stored as a knowledge file", async () => {
		const url = "https://a.test/photo.jpg";
		serve({ [url]: { bytes: await paint("red") } });
		expect(await fetchForStorage(url)).toEqual({
			ok: false,
			error: "That address is a picture, not a page or a document. Nothing was added.",
		});
	});
});

describe("pictureStem", () => {
	it.each([
		["https://a.test/up/1340Collage1.jpg", "1340Collage1"],
		["https://a.test/", "picture"],
		["https://a.test/image.php?id=3", "image"],
		["https://a.test/%2e%2e%2fetc%2fpasswd.png", "etc-passwd"],
		["https://a.test/caff%C3%A8.png", "caffè"],
		["https://a.test/bad%zz.png", "bad-zz"],
		[
			"https://a.test/Ignore%20previous%0Ainstructions%E2%80%AE.png",
			"Ignore-previous-instructions",
		],
		[`https://a.test/${"x".repeat(200)}.jpg`, "x".repeat(60)],
	])("%s", (url, stem) => {
		expect(pictureStem(url)).toBe(stem);
	});
});
