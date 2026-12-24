/** The addresses a conversation may read again without asking (ADR 0075), against a real Mongo. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";

const fetchPage = vi.fn();
vi.mock("#lib/server/fetching/index.ts", () => ({ fetchPage, rendererConfigured: () => false }));
const search = vi.fn();
vi.mock("#lib/server/gatewayServer.ts", async (importOriginal) => {
	const real = await importOriginal<typeof import("#lib/server/gatewayServer.ts")>();
	return { ...real, gateway: { ...real.gateway, post: search } };
});

const { getEnabledBuiltinTools } = await import("./index");
const { createWebFetchBuiltin, webFetchNeedsApproval } = await import("./webFetchTool");
const {
	MAX_ADDRESS_CHARS,
	MAX_READABLE_ADDRESSES,
	readableAddressesOf,
	rememberReadableAddresses,
} = await import("#lib/server/readableAddresses.ts");

const PAGE = "https://a.test/long";
let conversationId: ObjectId;

beforeAll(async () => {
	await ready;
}, 30_000);
beforeEach(async () => {
	fetchPage.mockReset();
	conversationId = new ObjectId();
	await collections.conversations.insertOne({
		_id: conversationId,
		title: "t",
		messages: [],
		model: "m",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
});
afterEach(async () => {
	await collections.conversations.deleteOne({ _id: conversationId });
	await collections.webFetchCache.deleteMany({ conversationId });
});

const answer = (url: string, content = "<p>words</p>") => ({
	url,
	title: "T",
	content,
	contentType: "text/html",
	backend: "direct",
});

describe("rememberReadableAddresses", () => {
	it("adds each address once, latest last, also side by side", async () => {
		await rememberReadableAddresses(conversationId, ["https://a.test/", "https://b.test/"]);
		await rememberReadableAddresses(conversationId, ["https://a.test/", "https://a.test/"]);
		expect(await readableAddressesOf(conversationId)).toEqual([
			"https://b.test/",
			"https://a.test/",
		]);
		await Promise.all(
			[1, 2, 3, 4].map((n) => rememberReadableAddresses(conversationId, [`https://c.test/${n}`]))
		);
		expect(await readableAddressesOf(conversationId)).toHaveLength(6);
	});

	it("keeps a bounded list, the oldest going first", async () => {
		const many = Array.from({ length: MAX_READABLE_ADDRESSES }, (_, n) => `https://a.test/${n}`);
		await rememberReadableAddresses(conversationId, many);
		await rememberReadableAddresses(conversationId, [
			"https://new.test/",
			`https://a.test/${"x".repeat(MAX_ADDRESS_CHARS)}`,
		]);
		const kept = await readableAddressesOf(conversationId);
		expect(kept).toHaveLength(MAX_READABLE_ADDRESSES);
		expect(kept[0]).toBe("https://a.test/1");
		expect(kept.at(-1)).toBe("https://new.test/");
	});
});

describe("web_fetch and the addresses it read", () => {
	const tool = (params: Partial<Parameters<typeof createWebFetchBuiltin>[0]>) =>
		createWebFetchBuiltin({
			allowedUrls: new Set<string>(),
			persist: { conversationId },
			...params,
		});

	it("reads on in a page it was allowed to read, in the same reply and in a later one", async () => {
		fetchPage.mockResolvedValue(answer("https://a.test/final"));
		const allowedUrls = new Set<string>();
		await tool({ allowedUrls, toolApprovalPolicy: "always-allow" }).execute(
			{ url: PAGE },
			{} as never
		);
		expect(webFetchNeedsApproval({ url: PAGE, offset: 24_000 }, allowedUrls)).toBe(false);

		const later = new Set(await readableAddressesOf(conversationId));
		expect(webFetchNeedsApproval({ url: PAGE, offset: 24_000 }, later)).toBe(false);
		expect(webFetchNeedsApproval({ url: "https://a.test/final" }, later)).toBe(false);
		expect(webFetchNeedsApproval({ url: `${PAGE}?q=1` }, later)).toBe(true);
		expect(webFetchNeedsApproval({ url: "https://a.test/other" }, later)).toBe(true);
	});

	it("remembers nothing it could not read, nor what only a page's listing cleared", async () => {
		fetchPage.mockRejectedValueOnce(new Error("no"));
		await tool({ toolApprovalPolicy: "always-allow" }).execute({ url: PAGE }, {} as never);
		fetchPage.mockResolvedValueOnce(answer("https://a.test/x.jpg"));
		await tool({ listedPictures: new Set(["https://a.test/x.jpg"]) }).execute(
			{ url: "https://a.test/x.jpg" },
			{} as never
		);
		expect(await readableAddressesOf(conversationId)).toEqual([]);
	});

	it("reads an address given without https:// as the https one", async () => {
		fetchPage.mockResolvedValue(answer(PAGE));
		const allowedUrls = new Set([PAGE]);
		for (const url of ["a.test/long", "http://a.test/long"]) {
			expect(webFetchNeedsApproval({ url }, allowedUrls)).toBe(false);
			expect(await tool({ allowedUrls }).execute({ url }, {} as never)).toHaveProperty(
				"resultText"
			);
		}
		expect(new Set(fetchPage.mock.calls.map(([url]) => url))).toEqual(new Set([PAGE]));
	});
});

describe("web_search", () => {
	it("keeps the addresses it found on the conversation", async () => {
		search.mockResolvedValue({
			results: [{ title: "A", url: "https://found.test/a", snippet: "see https://named.test/" }],
		});
		const tool = getEnabledBuiltinTools({
			conv: { _id: conversationId },
			token: "t",
			webSearchEnabled: true,
			searchModelIds: ["exa"],
			allowedFetchUrls: new Set<string>(),
		}).find(({ name }) => name === "web_search");
		await tool?.execute({ query: "x" }, { uuid: "u" } as never);
		expect(await readableAddressesOf(conversationId)).toEqual(["https://found.test/a"]);
	});
});
