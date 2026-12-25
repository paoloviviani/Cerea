/** The page's side of messages sent while a reply runs, against a scripted server. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	WaitingMessages,
	waitingHold,
	type Returned,
	type WaitingHost,
} from "./waitingMessages.svelte.ts";
import {
	chatDraftKey,
	clearAllComposerDrafts,
	dropUnsentDraft,
	keepUnsentSendAsDraft,
	readComposerDraft,
	writeComposerDraft,
} from "./composerDraft.ts";
import { sendRetry } from "./apiSend.ts";

vi.mock("#lib/utils/apiSend.ts", async (original) => ({
	...(await original<typeof import("./apiSend.ts")>()),
	uploadAttachments: async () => ["up"],
}));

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
	// No upload can be read back: only a file the page kept returns.
	if (url.includes("/uploads/")) return json({ code: "not_found", detail: "gone" }, 404);
	const [, chat, id] =
		/conversations\/([^/]+)\/waiting-messages\/?([^/]*)$/.exec(url.split("?")[0]) ?? [];
	requests.push(`${method} ${chat}`);
	await gates.get(`${method} ${chat}`);
	const rows = server.get(chat) ?? [];
	if (method === "GET") return json({ items: rows });
	if (method === "POST") {
		const body = JSON.parse(init.body as string);
		if (body.text === "refused") return json({ code: "limit_reached", detail: "full" }, 429);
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
/** A chat's draft as the page keeps it, with the page's own functions. */
const draft = (chat: string) => readComposerDraft(chatDraftKey(chat)) ?? "";
const unkeep = (chat: string, text: string) => void dropUnsentDraft(chatDraftKey(chat), text);
const keep = (chat: string, text: string) => void keepUnsentSendAsDraft(chatDraftKey(chat), text);
const returned: (Returned & { chat: string })[] = [];
const failed: string[] = [];

function make() {
	return new WaitingMessages({
		showing: (chat) => chat === current,
		messages: () => messages,
		giveBack: (chat, what) => {
			returned.push({ chat, ...what });
			if (what.replaces) unkeep(chat, what.replaces);
			if (what.text) keep(chat, what.text);
		},
		keep,
		unkeep,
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
	clearAllComposerDrafts();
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

		expect(draft("a")).toBe("one\n\ntwo");
	});

	it("are in the box as each is taken back, ahead of the files", async () => {
		server.set("a", held());
		const waiting = make();
		waiting.stopping("a");
		await waiting.refresh("a");
		server.set("a", held());
		returned.length = 0;
		clearAllComposerDrafts();
		const letGo = gate("DELETE a");
		waiting.stopping("a");
		const done = waiting.refresh("a");
		await vi.waitFor(() => expect(requests.at(-1)).toBe("DELETE a"));
		letGo();
		const second = gate("DELETE a");

		await vi.waitFor(() => expect(draft("a")).toBe("one"));
		second();
		await done;
		expect(draft("a")).toBe("one\n\ntwo");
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

		expect(draft("a")).toBe("one\n\ntwo");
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
		expect(draft("a")).toBe("first\n\nsecond");

		letGo();
		await Promise.all([first, second]);
		expect(draft("a")).toBe("");
	});

	it("leaves no copy and no sent text when something was put ahead of it", async () => {
		const waiting = make();
		const letGo = gate("POST a");
		const sent = add(waiting, "a", "sent");
		const refused = add(waiting, "a", "refused");
		waiting.keepUnsent("a");
		keep("a", "ahead");

		letGo();
		await Promise.all([sent, refused]);

		expect(draft("a")).toBe("refused\n\nahead");
	});

	it("leaves the draft alone when refused while another chat is on screen", async () => {
		const waiting = make();
		const letGo = gate("POST a");
		const refused = add(waiting, "a", "refused");
		waiting.keepUnsent("a");
		writeComposerDraft(chatDraftKey("a"), "ahead\n\nrefused\n\nbehind");
		current = "b";

		letGo();
		await refused;

		expect(draft("a")).toBe("ahead\n\nrefused\n\nbehind");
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

		expect(draft("a")).toBe("one\n\ntwo");
		expect(waiting.has("a")).toBe(false);
		requests.length = 0;
		await waiting.refresh("a");
		expect(requests).toEqual([]);
	});
});

describe("the files of a message this page stored", () => {
	const upload = { id: "up", name: "a.txt", type: "text/plain", size: 1 };

	it.each(["left the list as sent", "were given back with a deleted chat"])(
		"are let go once they %s",
		async (how) => {
			const waiting = make();
			await waiting.add(
				"a",
				{
					text: "with a file",
					files: [new File(["x"], "a.txt")],
					dictated: false,
					waitsFor: "r",
					timezone: "UTC",
					abilities: [],
				},
				Promise.resolve(true)
			);
			const [stored] = server.get("a") ?? [];
			if (how === "left the list as sent") {
				server.set("a", []);
				await waiting.refresh("a");
			} else waiting.abandon("a");
			returned.length = 0;

			// Only a kept file could come back without its upload being read.
			server.set("a", [{ ...stored, uploads: [upload] }]);
			await waiting.edit("a", stored.id);

			expect(returned.flatMap((r) => r.files)).toEqual([]);
			expect(returned.some((r) => r.lostFiles)).toBe(true);
		}
	);
});

describe("a withdrawal whose answer is lost", () => {
	const delays = [...sendRetry.delaysMs];
	beforeEach(() => void sendRetry.delaysMs.splice(0, Infinity, 1, 1, 1));
	afterEach(() => void sendRetry.delaysMs.splice(0, Infinity, ...delays));

	/** The server takes the message, and `losses` answers of the DELETE do not arrive. */
	function lossy(losses: number) {
		const urls: string[] = [];
		const given = new Map<string, { take: string | null; row: Row }>();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init: RequestInit = {}) => {
				if (init.method !== "DELETE") return answer(url, init);
				urls.push(url);
				const [path, query] = url.split("?");
				const id = decodeURIComponent(path.split("/").at(-1) as string);
				const take = new URLSearchParams(query).get("take");
				const found = server.get("a")?.find((r) => r.id === id);
				if (found) {
					server.set(
						"a",
						(server.get("a") ?? []).filter((r) => r !== found)
					);
					given.set(id, { take, row: found });
				}
				if (losses-- > 0) throw new TypeError("Failed to fetch");
				const kept = given.get(id);
				if (kept && take && kept.take === take) return json(kept.row);
				return json({ code: "not_found", detail: "gone" }, 404);
			})
		);
		return urls;
	}

	const takesOf = (urls: string[]) =>
		urls.map((url) => new URLSearchParams(url.split("?")[1]).get("take"));

	it("is repeated with the same take, and the text comes back once", async () => {
		server.set("a", [row("edit me")]);
		const urls = lossy(2);
		const waiting = make();
		await waiting.refresh("a");

		await waiting.edit("a", "edit me");

		expect(urls).toHaveLength(3);
		expect(takesOf(urls)[0]).toMatch(/^[0-9a-f-]{36}$/);
		expect(new Set(takesOf(urls)).size).toBe(1);
		expect(returned.map((r) => r.text)).toEqual(["edit me"]);
		expect(failed).toEqual([]);
	});

	it("keeps its take for when the user tries that message again", async () => {
		server.set("a", [row("edit me")]);
		const urls = lossy(4);
		const waiting = make();
		await waiting.refresh("a");

		await waiting.edit("a", "edit me");
		expect(failed).toHaveLength(1);
		expect(returned).toEqual([]);
		await waiting.edit("a", "edit me");

		expect(urls).toHaveLength(5);
		expect(new Set(takesOf(urls)).size).toBe(1);
		expect(returned.map((r) => r.text)).toEqual(["edit me"]);
	});

	it("gives the text back once when asked for twice meanwhile", async () => {
		server.set("a", [row("edit me")]);
		lossy(1);
		const waiting = make();
		await waiting.refresh("a");

		await Promise.all([waiting.edit("a", "edit me"), waiting.edit("a", "edit me")]);

		expect(returned.map((r) => r.text)).toEqual(["edit me"]);
	});

	it("is not repeated when refused", async () => {
		server.set("a", [row("edit me")]);
		const fetch = vi.fn(async (url: string, init: RequestInit = {}) =>
			init.method === "DELETE"
				? json({ code: "conflict", detail: "already being sent" }, 409)
				: answer(url, init)
		);
		vi.stubGlobal("fetch", fetch);
		const waiting = make();
		await waiting.refresh("a");

		await waiting.edit("a", "edit me");

		expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
		expect(failed).toEqual(["already being sent"]);
		expect(returned).toEqual([]);
	});
});
