import ConversationPage from "./+page.svelte";
import {
	renderWithApp,
	appNavigation,
	setPage,
	unmountRendered,
} from "#lib/components/__tests__/renderWithApp.ts";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import { page as browserPage } from "vitest/browser";
import { navigating } from "$app/state";
import { get } from "svelte/store";
import { error } from "#lib/stores/errors.ts";
import { pendingComposerPayload } from "#lib/stores/pendingComposerPayload.ts";
import {
	newConversationsStore,
	CONVERSATIONS_CONTEXT_KEY,
} from "#lib/stores/conversations.svelte.ts";
import {
	ActiveGenerationsStore,
	ACTIVE_GENERATIONS_CONTEXT_KEY,
} from "#lib/stores/activeGenerations.svelte.ts";
import {
	answerSend,
	answerUpload,
	failing,
	fakeReplies,
	finished as answered,
	problem,
	running as open,
	type ReplyScript,
} from "#lib/components/__tests__/fakeSendApi.ts";
import { FakeReplyStream } from "#lib/components/__tests__/fakeReplyStream.ts";
import type { SendRequest } from "#lib/utils/apiSend.ts";
import { chatDraftKey, readComposerDraft } from "#lib/utils/composerDraft.ts";

/**
 * The page is reused between chats. What a send or a Stop started in one chat must stay with
 * that chat when the user moves on while it is still waiting.
 */
vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));
vi.mock("#lib/stores/mcpServers.ts", async () => {
	const { writable, derived } = await import("svelte/store");
	const { vi } = await import("vitest");
	const allMcpServers = writable([]);
	const selectedServerIds = writable(new Set<string>());
	const enabledServers = derived([allMcpServers, selectedServerIds], ([$a, $s]) =>
		($a as { id: string }[]).filter((s) => ($s as Set<string>).has(s.id))
	);
	return {
		allMcpServers,
		selectedServerIds,
		enabledServers,
		enabledServersCount: derived(enabledServers, ($enabled) => ($enabled as unknown[]).length),
		mcpServersLoaded: writable(true),
		toggleServer: vi.fn(),
		disableAllServers: vi.fn(),
		healthCheckServer: vi.fn(async () => ({ status: "unknown" })),
	};
});
vi.mock("#lib/stores/mcpConnectors.ts", async () => {
	const { writable, derived } = await import("svelte/store");
	const { vi } = await import("vitest");
	const connectors = writable([]);
	const selectedConnectorIds = writable(new Set<string>());
	const enabledConnectors = derived([connectors, selectedConnectorIds], ([$a, $s]) =>
		($a as { id: string }[]).filter((c) => ($s as Set<string>).has(c.id))
	);
	return {
		connectors,
		connectorsLoaded: writable(true),
		connectorsFailed: writable(false),
		selectedConnectorIds,
		enabledConnectors,
		enabledConnectorsCount: derived(enabledConnectors, ($e) => ($e as unknown[]).length),
		totalEnabledMcpCount: derived(enabledConnectors, () => 0),
		refreshConnectors: vi.fn(async () => {}),
		toggleConnector: vi.fn(),
		disableAllConnectors: vi.fn(),
		selectConnector: vi.fn(),
		migrateCustomServers: vi.fn(async () => 0),
		addConnector: vi.fn(async () => ({})),
	};
});

/** Set to hold the reading of attachments until the returned promise resolves. */
let reading: Promise<void> | undefined;
vi.mock("#lib/utils/file2base64.ts", () => ({
	default: async () => {
		await reading;
		return "eA==";
	},
}));

const model = { id: "m", name: "M", displayName: "M", providers: [] } as never;
const t = new Date();
const msg = (
	id: string,
	from: string,
	content: string,
	ancestors: string[],
	children: string[]
) => ({
	id,
	from,
	content,
	ancestors,
	children,
	createdAt: t,
	updatedAt: t,
	...(from === "assistant"
		? {
				updates: [
					{ type: "finalAnswer", text: content },
					{ type: "status", status: "finished" },
				],
			}
		: {}),
});
const dataFor = (chat: string) => ({
	models: [model],
	oldModels: [],
	model: "m",
	title: "Chat",
	messages: [
		msg(`${chat}-u0`, "user", "one", [], [`${chat}-a0`]),
		msg(`${chat}-a0`, "assistant", "first answer", [`${chat}-u0`], []),
	],
	rootMessageId: `${chat}-u0`,
	knowledgeBases: [],
	prunedArtifactVersions: [],
	turnState: null,
});

const finished = (text: string) => answered(text);
/** A reply that stays open until the page aborts it. */
const running = () => open();
const parentGone = () => problem(404, "message_not_found");

/** The route's parameters, reactive as the app's are. */
const route = $state({ id: "c1" });
let posts: { chat: string; inputs?: string }[];
let stops: string[];
let polls: number;
let respond: (
	signal?: AbortSignal | null
) => Response | ReplyScript | Promise<Response | ReplyScript>;
/** What each posted send carried. */
let sent: { files: number; signal?: AbortSignal | null }[];
let stopAnswer: () => Response;
/** What a poll of the conversation finds: a turn that never settles keeps the poll going. */
let settled: boolean;

beforeEach(() => {
	localStorage.clear();
	route.id = "c1";
	posts = [];
	sent = [];
	stops = [];
	polls = 0;
	settled = true;
	respond = () => finished("ok");
	stopAnswer = () => new Response("{}", { status: 200 });
	reading = undefined;
	Object.assign(navigating, { to: null });
	error.set(undefined);
	vi.stubGlobal("EventSource", fakeReplies());
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const stop = url.match(/\/conversations\/(\w+)\/messages\/[^/]+\/stop$/);
			if (stop) {
				stops.push(stop[1]);
				return stopAnswer();
			}
			if (url.includes("/conversations/c1/messages?leaf=")) {
				polls++;
				return Response.json({ items: [{ status: settled ? "done" : "running", files: [] }] });
			}
			const chat = url.match(/\/conversations\/(\w+)\/messages$/)?.[1];
			if (chat && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as SendRequest;
				posts.push({ chat, inputs: body.text });
				sent.push({ files: body.uploads?.length ?? 0, signal: init.signal });
				return answerSend(body, respond(init.signal));
			}
			const upload = answerUpload(url, init);
			if (upload) return upload;
			return new Response("{}", { status: 200 });
		})
	);
});
afterEach(async () => {
	await unmountRendered();
	vi.unstubAllGlobals();
});

async function mount() {
	await (browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }).viewport(
		1280,
		800
	);
	const overrides = { params: route, route: { id: "/conversation/[id]" }, data: {} };
	setPage(overrides);
	const store = newConversationsStore();
	for (const id of ["c1", "c2"])
		store.prepend({ id, title: id, model: "m", updatedAt: new Date() });
	const screen = await renderWithApp(ConversationPage, { data: dataFor("c1") } as never, {
		page: overrides,
		context: new Map<unknown, unknown>([
			["settings", writable({ directPaste: false, activeModel: "m", streamingMode: "raw" })],
			[CONVERSATIONS_CONTEXT_KEY, store],
			[ACTIVE_GENERATIONS_CONTEXT_KEY, new ActiveGenerationsStore()],
		]),
	});
	const box = () => screen.container.querySelector("textarea") as HTMLTextAreaElement;
	const type = (text: string) => {
		box().focus();
		box().value = text;
		box().dispatchEvent(new Event("input", { bubbles: true }));
		box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
	};
	/** The click: Kit runs the guards and starts loading; the page still shows the old chat. */
	const leave = (chat: string, complete: Promise<void> = new Promise(() => {}), type = "link") => {
		const to = chat
			? { params: { id: chat }, route: { id: "/conversation/[id]" } }
			: { params: {}, route: { id: "/" } };
		Object.assign(navigating, { to });
		for (const [guard] of appNavigation().beforeNavigate.mock.calls as unknown as [
			(navigation: unknown) => void,
		][])
			guard({ type, to, complete });
	};
	/** The next chat has loaded: the route changes and its data replaces the old one. */
	const arrive = (chat: string, data = dataFor(chat)) => {
		Object.assign(navigating, { to: null });
		route.id = chat;
		void screen.rerender({ data } as never);
	};
	const switchTo = (chat: string) => {
		leave(chat);
		arrive(chat);
	};
	const attach = async (name: string) => {
		pendingComposerPayload.set({ files: [new File(["x"], name, { type: "text/plain" })] });
		await vi.waitFor(() => expect(screen.container.textContent).toContain(name));
	};
	/** Typed, not sent. */
	const write = (text: string) => {
		box().value = text;
		box().dispatchEvent(new Event("input", { bubbles: true }));
	};
	const stop = async () => {
		const button = await vi.waitFor(() => {
			const found = screen.container.querySelector(".stop-generating-btn");
			if (!found) throw new Error("no stop button");
			return found as HTMLButtonElement;
		});
		button.click();
	};
	return { screen, box, type, write, attach, leave, arrive, switchTo, stop };
}

/** Holds the post-turn refresh until the returned function is called. */
function holdRefresh() {
	let release: () => void = () => {};
	appNavigation().invalidate.mockImplementation(
		() => new Promise<undefined>((resolve) => (release = () => resolve(undefined)))
	);
	return () => release();
}

const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a send that is still waiting when the user opens another chat", () => {
	it("is not posted there, and stays as its own chat's draft", async () => {
		const { type, switchTo, box } = await mount();
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		switchTo("c2");
		release();
		await settle(300);
		expect(posts).toEqual([{ chat: "c1", inputs: "two" }]);
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("three");
		expect(readComposerDraft(chatDraftKey("c2"))).toBeNull();
		expect(box().value).toBe("");
	});

	it("does not hold back a send in the other chat", async () => {
		const { type, switchTo } = await mount();
		holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		switchTo("c2");
		await settle();
		type("over here");
		// Well inside the five seconds a send waits for its own chat.
		await vi.waitFor(() => expect(posts).toContainEqual({ chat: "c2", inputs: "over here" }), {
			timeout: 2000,
		});
	});

	it("left while its files are still being read, is not posted", async () => {
		const { type, switchTo } = await mount();
		type("two");
		switchTo("c2");
		await settle(300);
		expect(posts).toEqual([]);
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("two");
	});

	it("refused for a stale parent, is not re-sent in the other chat", async () => {
		const { type, switchTo } = await mount();
		respond = () => parentGone();
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		switchTo("c2");
		release();
		await settle(300);
		expect(posts).toEqual([{ chat: "c1", inputs: "two" }]);
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("two");
	});
});

describe("while the next chat is still loading", () => {
	it("a send whose wait ends is not posted, and stays as its chat's draft", async () => {
		const { screen, type, box, leave, arrive } = await mount();
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		leave("c2");
		// Stored at once, before anything is waited for.
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("three");
		release();
		await settle(300);
		arrive("c2");
		await settle();
		expect(posts).toEqual([{ chat: "c1", inputs: "two" }]);
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("three");
		expect(readComposerDraft(chatDraftKey("c2"))).toBeNull();
		expect(box().value).toBe("");
		expect(screen.container.querySelector(".stop-generating-btn")).toBeNull();
	});

	it("a send made then is not posted either", async () => {
		const { type, leave, arrive } = await mount();
		respond = running;
		leave("c2");
		await settle(50);
		type("two");
		await settle(300);
		arrive("c2");
		await settle();
		expect(posts).toEqual([]);
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("two");
	});
});

describe("leaving keeps the text", () => {
	it("of a waiting send ahead of what was typed after it", async () => {
		const { type, write, switchTo } = await mount();
		holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		write("four");
		switchTo("c2");
		await settle(600);
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("three\n\nfour");
	});

	it("in the box of a new page for the same chat", async () => {
		const { screen, type, leave } = await mount();
		holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		leave("");
		await settle(50);
		await screen.unmount();
		appNavigation().beforeNavigate.mockClear();
		Object.assign(navigating, { to: null });
		const again = await mount();
		await vi.waitFor(() => expect(again.box().value).toBe("three"));
	});

	it("but not when the same chat is opened again, or another guard cancels", async () => {
		const { type, box, leave, arrive } = await mount();
		let release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		leave("c1");
		Object.assign(navigating, { to: null });
		leave("c2", Promise.reject(new Error("navigation cancelled")));
		Object.assign(navigating, { to: null });
		await settle(50);
		expect(box().value).toBe("");
		expect(readComposerDraft(chatDraftKey("c1"))).toBeNull();
		release();
		await vi.waitFor(() => expect(posts).toContainEqual({ chat: "c1", inputs: "three" }));
		arrive("c1");
		release = () => {};
	});
});

describe("attachments", () => {
	it("that were not sent do not follow into the other chat", async () => {
		const { screen, attach, switchTo } = await mount();
		await attach("notes.txt");
		switchTo("c2");
		await vi.waitFor(() => expect(screen.container.textContent).not.toContain("notes.txt"));
	});

	it("of a send that was held back are reported as not kept", async () => {
		const { screen, type, attach, switchTo } = await mount();
		holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		await attach("notes.txt");
		type("three");
		await settle();
		switchTo("c2");
		await vi.waitFor(() => expect(get(error)).toContain("not kept"), { timeout: 7000 });
		expect(posts).toHaveLength(1);
		expect(screen.container.textContent).not.toContain("notes.txt");
	});
});

describe("a send left while its attachments are read", () => {
	const hold = () => {
		let release = () => {};
		reading = new Promise<void>((resolve) => (release = resolve));
		return () => release();
	};

	it("adds nothing to the chat on the way back", async () => {
		const { screen, type, attach, switchTo } = await mount();
		await attach("notes.txt");
		const release = hold();
		type("never sent");
		await settle();
		switchTo("c2");
		await settle();
		switchTo("c1");
		await settle();
		release();
		await settle(300);
		expect(posts).toEqual([]);
		const thread = [...screen.container.querySelectorAll("[data-message-id]")];
		expect(thread.map((el) => el.textContent).join()).not.toContain("never sent");
	});

	it("leaves the newer send's stream alone", async () => {
		const { screen, type, attach, switchTo } = await mount();
		await attach("notes.txt");
		const release = hold();
		type("two");
		await settle();
		switchTo("c2");
		await settle();
		respond = running;
		type("over here");
		await vi.waitFor(() => expect(posts).toEqual([{ chat: "c2", inputs: "over here" }]));
		release();
		await settle(300);
		expect(screen.container.querySelector(".stop-generating-btn")).not.toBeNull();
	});
});

describe("a Stop still under way when the user opens another chat", () => {
	it("is retried on the chat it was pressed in", async () => {
		const { type, switchTo, stop } = await mount();
		respond = running;
		let failures = 1;
		stopAnswer = () => new Response("{}", { status: failures-- > 0 ? 500 : 200 });
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await stop();
		await vi.waitFor(() => expect(stops).toHaveLength(1));
		switchTo("c2");
		await vi.waitFor(() => expect(stops).toHaveLength(2), { timeout: 3000 });
		expect(stops).toEqual(["c1", "c1"]);
	});

	it("stops polling its chat", async () => {
		const { type, switchTo, stop } = await mount();
		respond = running;
		settled = false;
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await stop();
		await vi.waitFor(() => expect(polls).toBeGreaterThan(0));
		switchTo("c2");
		await settle(100);
		const then = polls;
		// Longer than two polling intervals.
		await settle(1000);
		expect(polls).toBe(then);
	});
});

describe("a Stop that never reaches the server", () => {
	it("gives the Stop button back and refreshes the chat", async () => {
		const { screen, type, stop } = await mount();
		respond = running;
		stopAnswer = () => new Response("{}", { status: 500 });
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await stop();
		await vi.waitFor(() => expect(stops).toHaveLength(4), { timeout: 8000 });
		await vi.waitFor(() =>
			expect(screen.container.querySelector(".stop-generating-btn")).not.toBeNull()
		);
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		// The turn was never settled, so nothing waited for it to be.
		expect(polls).toBe(0);
	});
});

/** A request whose response never arrives: it ends only when the page aborts it. */
const unanswered = (signal?: AbortSignal | null) =>
	new Promise<Response>((_, reject) =>
		signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
	);
const cancelled = () => {
	const complete = Promise.reject(new Error("navigation cancelled"));
	complete.catch(() => {});
	return complete;
};

describe("a second message while one waits", () => {
	it("goes back in the box, and a repeat of the waiting one is dropped", async () => {
		const { type, box } = await mount();
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		type("three");
		await settle();
		expect(box().value).toBe("");
		type("four");
		await settle();
		expect(box().value).toBe("four");
		release();
		await vi.waitFor(() => expect(posts).toHaveLength(2));
		await settle(300);
		expect(posts.map((post) => post.inputs)).toEqual(["two", "three"]);
		expect(box().value).toBe("four");
	});

	it("keeps the attachments added for it", async () => {
		const { screen, type, attach, box } = await mount();
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		await attach("notes.txt");
		type("four");
		release();
		await vi.waitFor(() => expect(posts).toHaveLength(2));
		await settle(300);
		expect(sent[1].files).toBe(0);
		expect(box().value).toBe("four");
		expect(screen.container.textContent).toContain("notes.txt");
	});
});

/** Sends the last user message again with other words, through its Edit form. */
async function edit(screen: Awaited<ReturnType<typeof mount>>["screen"], text: string) {
	const button = await vi.waitFor(() => {
		const found = [
			...screen.container.querySelectorAll<HTMLButtonElement>('button[title="Edit"]'),
		].at(-1);
		if (!found) throw new Error("no edit button");
		return found;
	});
	button.click();
	const field = await vi.waitFor(() => {
		const found = screen.container.querySelector<HTMLTextAreaElement>("form textarea[rows='5']");
		if (!found) throw new Error("no edit form");
		return found;
	});
	field.value = text;
	field.form?.requestSubmit();
}

describe("a send the server refuses while the box has text", () => {
	const refusal = () => problem(429, "rate_limited", "Too many requests");

	it("comes back ahead of that text", async () => {
		const { type, box } = await mount();
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		type("four");
		await vi.waitFor(() => expect(box().value).toBe("four"));
		respond = refusal;
		release();
		await vi.waitFor(() => expect(posts).toHaveLength(2));
		await vi.waitFor(() => expect(box().value).toBe("three\n\nfour"));
		await settle();
		expect(box().value).toBe("three\n\nfour");
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("three\n\nfour");
		release();
	});

	it("does so too when it fails before it is posted", async () => {
		const { type, attach, box } = await mount();
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		await attach("notes.txt");
		type("three");
		await settle();
		type("four");
		await vi.waitFor(() => expect(box().value).toBe("four"));
		reading = Promise.reject(new Error("unreadable"));
		reading.catch(() => {});
		release();
		await vi.waitFor(() => expect(box().value).toBe("three\n\nfour"));
		expect(posts).toHaveLength(1);
		release();
	});
});

describe("the same edit sent twice while a send waits", () => {
	it("is in the box once", async () => {
		const { screen, type, box } = await mount();
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		await edit(screen, "uno");
		await vi.waitFor(() => expect(box().value).toBe("uno"));
		await edit(screen, "uno");
		await settle();
		expect(box().value).toBe("uno");
		release();
	});
});

describe("files attached for the next message", () => {
	/** The next send takes the file that is still in the box. */
	async function expectKept(page: Awaited<ReturnType<typeof mount>>, before = 1) {
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalledTimes(before));
		await settle();
		expect(page.screen.container.textContent).toContain("notes.txt");
		page.type("next");
		await vi.waitFor(() => expect(posts).toHaveLength(before + 1));
		expect(sent.map((post) => post.files)).toEqual([...Array(before).fill(0), 1]);
	}

	it("stay there when a reply is retried", async () => {
		const page = await mount();
		await page.attach("notes.txt");
		const retry = page.screen.container.querySelector<HTMLButtonElement>(
			'[data-testid="msg-action-retry"]'
		);
		retry?.click();
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await expectKept(page);
	});

	it("stay there when a message is edited", async () => {
		const page = await mount();
		// The first message of a thread has no sibling here: edit a second one.
		page.type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		await settle();
		await page.attach("notes.txt");
		await edit(page.screen, "dos");
		await vi.waitFor(() => expect(posts).toHaveLength(2));
		await expectKept(page, 2);
	});
});

describe("a posted send left before its response", () => {
	/** An answer that is given when the returned function is called. */
	function held() {
		let answer: (script: ReplyScript) => void = () => {};
		respond = () => new Promise<ReplyScript>((resolve) => (answer = resolve));
		return () => answer(running());
	}

	it("keeps its text until then: the server may never have received it", async () => {
		const { type, leave } = await mount();
		respond = unanswered;
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		leave("c2");
		await settle();
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("two");
	});

	it("is not cancelled, and the draft goes once the server has it", async () => {
		const { type, switchTo } = await mount();
		const answer = held();
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		switchTo("c2");
		await settle();
		expect(sent[0].signal?.aborted ?? false).toBe(false);

		answer();

		await vi.waitFor(() => expect(readComposerDraft(chatDraftKey("c1"))).toBeNull());
	});

	it("is as it was when another guard keeps the user on the page", async () => {
		const { type, leave, box } = await mount();
		const answer = held();
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		leave("c2", cancelled());
		Object.assign(navigating, { to: null });
		await settle();
		expect(box().value).toBe("");
		expect(readComposerDraft(chatDraftKey("c1"))).toBeNull();

		answer();

		await vi.waitFor(() => expect(FakeReplyStream.opened).toHaveLength(1));
		expect(box().value).toBe("");
	});

	it("keeps its text when it failed before the cancelled navigation was known", async () => {
		const { type, leave, box } = await mount();
		let answer: () => void = () => {};
		respond = () =>
			new Promise<Response>(
				(resolve) => (answer = () => resolve(problem(429, "rate_limited", "Too many requests")))
			);
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		let cancel: () => void = () => {};
		const complete = new Promise<void>(
			(_, reject) => (cancel = () => reject(new Error("navigation cancelled")))
		);
		complete.catch(() => {});
		leave("c2", complete);
		answer();
		await settle();

		cancel();
		Object.assign(navigating, { to: null });
		await settle();

		expect(box().value).toBe("two");
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("two");
	});

	it("keeps what was typed after it", async () => {
		const { type, write, leave, box } = await mount();
		const answer = held();
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		leave("c2");
		await vi.waitFor(() => expect(box().value).toBe("two"));
		write("two\n\nthree");

		answer();

		await vi.waitFor(() => expect(box().value).toBe("three"));
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("three");
	});

	it("is stopped once the server has it, when Stop was pressed before leaving", async () => {
		const { type, stop, switchTo } = await mount();
		const answer = held();
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await stop();
		switchTo("c2");
		await settle();
		expect(stops).toEqual([]);

		answer();

		await vi.waitFor(() => expect(stops).toEqual(["c1"]));
		expect(readComposerDraft(chatDraftKey("c1"))).toBeNull();
	});
});

describe("the re-send after the server asked for a sync", () => {
	it("carries the first send's attachments, not one added meanwhile", async () => {
		const { screen, type, attach } = await mount();
		await attach("first.txt");
		respond = () => {
			respond = () => finished("ok");
			return parentGone();
		};
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		await attach("later.txt");
		release();
		await vi.waitFor(() => expect(posts).toHaveLength(2));
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalledTimes(2));
		release();
		await settle();
		type("three");
		await vi.waitFor(() => expect(posts).toHaveLength(3));
		// The first file went twice and not again; the later one went with the next message.
		expect(sent.map((post) => post.files)).toEqual([1, 1, 1]);
		expect(screen.container.textContent?.match(/later\.txt/g)).toHaveLength(1);
		release();
	});
});

describe("a refused send whose chat the refresh finds deleted", () => {
	it("puts the text back in the box and removes its uploads", async () => {
		const { screen, type, attach, box } = await mount();
		await attach("first.txt");
		respond = () => parentGone();
		appNavigation().invalidate.mockImplementation(async () => {
			await screen.rerender({ data: { ...dataFor("c1"), deleted: true } } as never);
			return undefined;
		});
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		await settle(300);
		expect(box().value).toBe("two");
		expect(posts).toHaveLength(1);
		const removed = vi
			.mocked(fetch)
			.mock.calls.filter(([, init]) => init?.method === "DELETE")
			.map(([url]) => String(url));
		expect(removed).toEqual([expect.stringMatching(/\/api\/v3\/uploads\/up\d+$/)]);
	});
});

/** A turn that fails, with its refresh held: the failed reply offers Continue. */
async function failedTurn() {
	const page = await mount();
	respond = () => {
		respond = () => finished("ok");
		return failing("half", "it broke");
	};
	const release = holdRefresh();
	page.type("two");
	const button = await vi.waitFor(() => {
		const found = page.screen.container.querySelector('[data-testid="turn-failed-continue"]');
		if (!found) throw new Error("no continue button");
		return found as HTMLButtonElement;
	});
	await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
	return { ...page, release, resume: () => button.click() };
}

describe("the automatic Continue prompt", () => {
	it("is not put in the box when a send is already waiting", async () => {
		const { type, resume, release, box } = await failedTurn();
		type("three");
		resume();
		await settle();
		expect(box().value).toBe("");
		release();
		await vi.waitFor(() => expect(posts).toHaveLength(2));
		await settle(300);
		expect(posts.map((post) => post.inputs)).toEqual(["two", "three"]);
		expect(box().value).toBe("");
	});

	it("is not kept as the draft when the user leaves", async () => {
		const { resume, switchTo, release, box } = await failedTurn();
		resume();
		await settle();
		switchTo("c2");
		release();
		await settle(300);
		expect(posts).toHaveLength(1);
		expect(readComposerDraft(chatDraftKey("c1"))).toBeNull();
		expect(box().value).toBe("");
	});
});

describe("a page unload that another guard cancels", () => {
	it("keeps the stored draft: the browser may still let the user go", async () => {
		const { type, leave } = await mount();
		holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		leave("", cancelled(), "leave");
		Object.assign(navigating, { to: null });
		await settle(100);
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("three");
	});
});

describe("a refresh that fails after a send", () => {
	it("does not leave the send behind", async () => {
		const { type, write, attach, leave } = await mount();
		await attach("notes.txt");
		reading = Promise.reject(new Error("unreadable"));
		reading.catch(() => {});
		appNavigation().invalidate.mockImplementationOnce(() => Promise.reject(new Error("offline")));
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		await settle();
		reading = undefined;
		respond = running;
		write("");
		type("again");
		await vi.waitFor(() => expect(FakeReplyStream.opened).toHaveLength(1));
		// A send still listed as not posted would keep this click from closing the stream.
		leave("c1");
		expect(FakeReplyStream.opened.at(-1)?.readyState).toBe(FakeReplyStream.CLOSED);
	});
});
