/** The page's side of messages sent while a reply runs, against a scripted server. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	WaitingMessages,
	waitingHold,
	type Returned,
	type WaitingHost,
} from "./waitingMessages.svelte.ts";

type Row = Record<string, unknown> & { id: string };

const server = new Map<string, Row[]>();
/** Calls held back until let go, by "METHOD chat". */
const gates = new Map<string, Promise<void>>();
const requests: string[] = [];

const row = (id: string, extra: object = {}): Row => ({
	id,
	waitsFor: "r",
	text: id,
	uploads: [],
	files: [],
	state: "waiting",
	createdAt: "2026-01-01T00:00:00Z",
	...extra,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function answer(url: string, init: RequestInit = {}) {
	const method = init.method ?? "GET";
	const [, chat, id] = /conversations\/([^/]+)\/waiting-messages\/?([^/]*)$/.exec(url) ?? [];
	requests.push(`${method} ${chat}`);
	await gates.get(`${method} ${chat}`);
	const rows = server.get(chat) ?? [];
	if (method === "GET") return json({ items: rows });
	if (method === "POST") {
		const body = JSON.parse(init.body as string);
		const made = row(body.messageId, { text: body.text, waitsFor: body.waitsFor });
		server.set(chat, [...rows, made]);
		return json(made, 201);
	}
	const found = rows.find((r) => r.id === id);
	if (!found) return json({ code: "not_found", detail: "gone" }, 404);
	server.set(
		chat,
		rows.filter((r) => r !== found)
	);
	return json(found);
}

const gate = (key: string) => {
	let open = () => {};
	gates.set(key, new Promise<void>((resolve) => (open = resolve)));
	return () => {
		gates.delete(key);
		open();
	};
};

let current = "a";
let messages: ReturnType<WaitingHost["messages"]> = [];
const draft = new Map<string, string[]>();
const returned: (Returned & { chat: string })[] = [];
const failed: string[] = [];

function make() {
	return new WaitingMessages({
		showing: (chat) => chat === current,
		messages: () => messages,
		giveBack: (chat, what) => returned.push({ chat, ...what }),
		keep: (chat, text) => draft.set(chat, [text, ...(draft.get(chat) ?? [])]),
		unkeep: (chat, text) =>
			draft.set(
				chat,
				(draft.get(chat) ?? []).filter((kept) => kept !== text)
			),
		reload: async () => true,
		failed: (sentence) => failed.push(sentence),
	});
}

const add = (waiting: WaitingMessages, chat: string, text: string) =>
	waiting.add(
		chat,
		{ text, files: [], dictated: false, waitsFor: "r", timezone: "UTC", abilities: [] },
		Promise.resolve(true)
	);

const texts = (waiting: WaitingMessages, chat: string) => waiting.items(chat).map((i) => i.text);

const hold = waitingHold.ms;

beforeEach(() => {
	vi.stubGlobal("fetch", vi.fn(answer));
	server.clear();
	gates.clear();
	draft.clear();
	requests.length = returned.length = failed.length = 0;
	current = "a";
	messages = [];
});

afterEach(() => {
	vi.unstubAllGlobals();
	waitingHold.ms = hold;
	Reflect.deleteProperty(document, "visibilityState");
});

describe("the waiting list across chats", () => {
	it("keeps each chat's list, and does not queue one chat behind another", async () => {
		server.set("a", [row("of a")]);
		const waiting = make();
		await waiting.refresh("a");
		const letGo = gate("POST a");
		void add(waiting, "a", "slow");

		current = "b";
		await add(waiting, "b", "of b");

		expect(texts(waiting, "b")).toEqual(["of b"]);
		expect(texts(waiting, "a")).toEqual(["of a", "slow"]);
		letGo();
		await vi.waitFor(() => expect(waiting.has("a")).toBe(true));
		expect(texts(waiting, "b")).toEqual(["of b"]);
	});

	it("reads again for the chat asked for last", async () => {
		server.set("b", [row("of b")]);
		const waiting = make();
		const letGo = gate("GET a");
		void waiting.refresh("a");
		current = "b";
		void waiting.refresh("b");
		letGo();

		await vi.waitFor(() => expect(texts(waiting, "b")).toEqual(["of b"]));
	});
});

describe("what hides a line", () => {
	it("only the whole of a message, not a part of one or a message of files alone", async () => {
		server.set("a", [
			row("go", { uploads: [] }),
			row("on"),
			row("file", { text: undefined, uploads: [{ id: "u", name: "n", type: "t", size: 1 }] }),
		]);
		const waiting = make();
		await waiting.refresh("a");

		messages = [{ id: "m", from: "user", content: "go away", ancestors: ["r"] }];
		expect(waiting.items("a")).toHaveLength(3);

		messages = [{ id: "m", from: "user", content: "go\n\non", ancestors: ["r"] }];
		expect(waiting.items("a").map((i) => i.id)).toEqual(["file"]);
	});
});

describe("held messages", () => {
	const held = () => [row("one", { state: "held" }), row("two", { state: "held" })];

	it("come back at once to the tab that pressed Stop, all together", async () => {
		server.set("a", held());
		const waiting = make();
		waiting.stopping("a");

		await waiting.refresh("a");

		expect(returned.map((r) => r.text)).toEqual(["one\n\ntwo"]);
	});

	it("are left a while to that tab by another, then taken by one alone", async () => {
		server.set("a", held());
		const waiting = make();
		await waiting.refresh("a");
		expect(returned).toEqual([]);

		waitingHold.ms = 0;
		const other = make();
		await other.refresh("a");
		await Promise.all([waiting.refresh("a"), other.refresh("a")]);

		expect(returned.map((r) => r.text)).toEqual(["one\n\ntwo"]);
	});

	it("are not taken by a hidden tab", async () => {
		server.set("a", held());
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "hidden",
		});
		const waiting = make();
		waiting.stopping("a");

		await waiting.refresh("a");

		expect(server.get("a")).toHaveLength(2);
		expect(returned).toEqual([]);
	});

	it("say why their send was refused", async () => {
		server.set("a", [
			row("one", { state: "held", refusal: { code: "unauthenticated", detail: "x" } }),
		]);
		const waiting = make();
		waiting.stopping("a");

		await waiting.refresh("a");

		expect(failed).toEqual(["You are signed out. Sign in again."]);
	});
});

describe("a message the server does not have yet", () => {
	it("is in the chat's draft once the user leaves, until the server has it", async () => {
		const waiting = make();
		const letGo = gate("POST a");
		const first = add(waiting, "a", "first");
		const second = add(waiting, "a", "second");

		waiting.keepUnsent("a");
		expect(draft.get("a")).toEqual(["first", "second"]);

		letGo();
		await Promise.all([first, second]);
		expect(draft.get("a")).toEqual([]);
	});

	it("counts as expected, a Stop and send does not", async () => {
		const waiting = make();
		waiting.placeholder("a", "stop and send", 0);
		expect(waiting.expects("a")).toBe(false);
		const letGo = gate("POST a");
		const sent = add(waiting, "a", "queued");
		expect(waiting.expects("a")).toBe(true);
		letGo();
		await sent;
	});
});

describe("a deleted chat", () => {
	it("gives its waiting texts back and is read no more", async () => {
		server.set("a", [row("one"), row("two")]);
		const waiting = make();
		await waiting.refresh("a");

		waiting.abandon("a");

		expect(returned.map((r) => r.text)).toEqual(["one\n\ntwo"]);
		expect(waiting.has("a")).toBe(false);
		requests.length = 0;
		await waiting.refresh("a");
		expect(requests).toEqual([]);
	});
});
