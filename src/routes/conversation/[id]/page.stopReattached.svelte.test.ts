import { error } from "#lib/stores/errors.ts";
import ConversationPage from "./+page.svelte";
import { renderWithApp, appNavigation, setPage } from "#lib/components/__tests__/renderWithApp.ts";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { get, writable } from "svelte/store";
import { FakeReplyStream } from "#lib/components/__tests__/fakeReplyStream.ts";
import { page as browserPage, userEvent } from "vitest/browser";
import {
	newConversationsStore,
	CONVERSATIONS_CONTEXT_KEY,
} from "#lib/stores/conversations.svelte.ts";
import {
	ActiveGenerationsStore,
	ACTIVE_GENERATIONS_CONTEXT_KEY,
} from "#lib/stores/activeGenerations.svelte.ts";

/**
 * A page reloaded while a browser approval card waits follows the turn over the re-attach
 * stream. Stop closes that stream, so the card's end has to come from a refresh: without one
 * the card kept live buttons whose click ran nothing.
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

const model = { id: "m", name: "M", displayName: "M", providers: [] } as never;
const t = new Date();

const request = {
	type: "elicitation",
	subtype: "request",
	toolUuid: "call-1",
	request: {
		elicitationId: "11111111-1111-4111-8111-111111111111",
		server: "browser_act",
		mode: "form",
		message: "Click Save",
		fields: [],
		toolApproval: { tool: "browser_act", args: {} },
		browse: { sentence: "Click Save", site: "example.com" },
	},
};
const stopped = {
	type: "elicitation",
	subtype: "resolved",
	elicitationId: "11111111-1111-4111-8111-111111111111",
	action: "cancel",
	resolution: "aborted",
};

const treeWith = (updates: unknown[], extra: Record<string, unknown> = {}) => [
	{
		id: "u0",
		from: "user",
		content: "save it",
		ancestors: [],
		children: ["a0"],
		createdAt: t,
		updatedAt: t,
	},
	{
		id: "a0",
		from: "assistant",
		content: "",
		generationId: "g0",
		ancestors: ["u0"],
		children: [],
		createdAt: t,
		updatedAt: t,
		updates,
		...extra,
	},
];
const running = { type: "turnState", state: "running", serverNow: t.getTime() };
const dataFor = (messages: unknown[]) => ({
	models: [model],
	oldModels: [],
	model: "m",
	title: "Chat",
	messages,
	rootMessageId: "u0",
	knowledgeBases: [],
	prunedArtifactVersions: [],
	turnState: null,
});

/** What the server holds once the stopped turn is saved, and while it is not. */
let saved = false;
/** Set to hold the stop request open. */
let stopHeld: Promise<void> | undefined;
/** The status the stop request is answered with. */
let stopStatus = 200;
/** The status the stop of the earlier reply `e0` is answered with. */
let earlierStopStatus = 200;
/** What each stop through the API named. */
let stopBodies: unknown[];
/** The reply stream of a send, fed by the test. */
/** The reply of the send made here, once the server has taken it. */
let replyId: string | undefined;

const reply = () =>
	FakeReplyStream.opened.find((stream) => stream.url.includes(`/messages/${replyId}/events`));
/** A token and a keep-alive: the second makes the page show the first at once. */
let number = 0;
const say = (token: string) => {
	const stream = reply();
	if (!number) stream?.replay("");
	stream?.delta(token, ++number);
	const status = { status: "keepAlive" };
	stream?.emit("status", { type: "status", id: "status", afterPart: 1, status });
};

beforeEach(() => {
	saved = false;
	stopHeld = undefined;
	stopStatus = 200;
	earlierStopStatus = 200;
	replyId = undefined;
	number = 0;
	stopBodies = [];
	FakeReplyStream.reset();
	vi.stubGlobal("EventSource", FakeReplyStream);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/messages/e0/stop")) {
				return new Response("{}", { status: earlierStopStatus });
			} else if (url.endsWith("/messages/a0/stop")) {
				stopBodies.push(JSON.parse(String(init?.body)));
				await stopHeld;
				return new Response("{}", { status: stopStatus });
			} else if (url.endsWith("/conversations/c1/messages?leaf=a0&limit=1")) {
				return Response.json({ items: [{ status: saved ? "stopped" : "running" }] });
			} else if (url.endsWith("/conversations/c1/messages") && init?.method === "POST") {
				replyId = (JSON.parse(String(init.body)) as { replyId: string }).replyId;
				return Response.json({ messageId: "m", replyId, eventNumber: 0 }, { status: 202 });
			}
			return new Response("{}", { status: 200 });
		})
	);
});
afterEach(() => vi.unstubAllGlobals());

async function mount() {
	setPage({ params: { id: "c1" }, route: { id: "/conversation/[id]" }, data: {} });
	const store = newConversationsStore();
	store.prepend({ id: "c1", title: "Chat", model: "m", updatedAt: new Date() });
	const settings = writable({ directPaste: false, activeModel: "m", streamingMode: "raw" });
	const screen = await renderWithApp(
		ConversationPage,
		{ data: dataFor(treeWith([running, request])) } as never,
		{
			page: { params: { id: "c1" }, route: { id: "/conversation/[id]" }, data: {} },
			context: new Map<unknown, unknown>([
				["settings", settings],
				[CONVERSATIONS_CONTEXT_KEY, store],
				[ACTIVE_GENERATIONS_CONTEXT_KEY, new ActiveGenerationsStore()],
			]),
		}
	);
	const allow = () =>
		[...screen.container.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Allow this action")
		);
	await vi.waitFor(() => expect(allow()).toBeDefined());
	const stop = () =>
		vi.waitFor(() => {
			const button = screen.container.querySelector(".stop-generating-btn");
			if (!button) throw new Error("no stop button yet");
			(button as HTMLButtonElement).click();
		});
	const calls = (suffix: string) =>
		vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith(suffix)).length;
	return { screen, allow, stop, calls };
}

async function open(data: ReturnType<typeof dataFor>) {
	setPage({ params: { id: "c1" }, route: { id: "/conversation/[id]" }, data: {} });
	const screen = await renderWithApp(ConversationPage, { data } as never, {
		page: { params: { id: "c1" }, route: { id: "/conversation/[id]" }, data: {} },
		context: new Map<unknown, unknown>([
			["settings", writable({ directPaste: false, activeModel: "m", streamingMode: "raw" })],
			[CONVERSATIONS_CONTEXT_KEY, newConversationsStore()],
			[ACTIVE_GENERATIONS_CONTEXT_KEY, new ActiveGenerationsStore()],
		]),
	});
	const stopButton = () => screen.container.querySelector(".stop-generating-btn");
	/** What the page's load answers once the chat is gone. */
	const deleted = (now = data) => screen.rerender({ data: { ...now, deleted: true } } as never);
	return { screen, stopButton, deleted };
}

/** The server's answer for a chat that is not there. */
const notThere = (status = 404) =>
	Response.json(status === 404 ? { code: "not_found" } : {}, { status });

/** Answers the chat's own address with `answer`, and everything else as before. */
function chatAnswers(answer: () => Response) {
	const rest = vi.mocked(fetch).getMockImplementation() as typeof fetch;
	let asked = 0;
	vi.mocked(fetch).mockImplementation(async (input, init) => {
		if (!String(input).endsWith("/conversations/c1")) return rest(input, init);
		asked++;
		return answer();
	});
	return () => asked;
}

describe("Escape while a reply is written", () => {
	const data = () => dataFor(treeWith([running], { content: "half a reply" }));

	it("only closes the menu that is open, and stops the reply when none is", async () => {
		const { screen, stopButton } = await open(data());
		await vi.waitFor(() => expect(stopButton()).not.toBeNull());
		await userEvent.fill(
			screen.container.querySelector("textarea") as HTMLTextAreaElement,
			"one more thing"
		);
		const more = screen.getByRole("button", { name: "More ways to send" });
		(more.element() as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		const menu = () => document.querySelector('[role="menu"]');
		await vi.waitFor(() => expect(menu()).not.toBeNull());

		await userEvent.keyboard("{Escape}");
		await vi.waitFor(() => expect(menu()).toBeNull());
		expect(stopBodies).toEqual([]);
		expect(stopButton()).not.toBeNull();

		await userEvent.keyboard("{Escape}");
		await vi.waitFor(() => expect(stopBodies).toHaveLength(1));
	});
});

describe("a chat deleted elsewhere while its reply streams", () => {
	const data = () => dataFor(treeWith([running], { content: "half a reply" }));

	it("stops generating once the chat no longer answers, says so, and keeps the text", async () => {
		const { screen, stopButton, deleted } = await open(data());
		await vi.waitFor(() => expect(stopButton()).not.toBeNull());
		await vi.waitFor(() => expect(FakeReplyStream.opened).toHaveLength(1));
		chatAnswers(() => notThere());
		appNavigation().invalidate.mockImplementation(async () => {
			await deleted();
		});
		error.set(undefined);
		// The server closes the stream; the browser's own reconnection is answered 404.
		FakeReplyStream.opened[0].fail("lost");
		FakeReplyStream.opened[0].fail("refused");
		await vi.waitFor(() => expect(stopButton()).toBeNull(), { timeout: 8000 });
		expect(get(error)).toBe("This chat was deleted.");
		await expect.element(screen.getByText("half a reply")).toBeInTheDocument();
		expect(FakeReplyStream.opened).toHaveLength(1);
		screen.unmount();
	}, 20_000);

	it("does not take a proxy's 404 for a deletion", async () => {
		const { screen, stopButton } = await open(data());
		await vi.waitFor(() => expect(FakeReplyStream.opened).toHaveLength(1));
		const asked = chatAnswers(() => new Response("Not Found", { status: 404 }));
		FakeReplyStream.opened[0].fail("refused");
		await vi.waitFor(() => expect(asked()).toBe(1), { timeout: 8000 });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(appNavigation().invalidate).not.toHaveBeenCalled();
		expect(stopButton()).not.toBeNull();
		screen.unmount();
	}, 20_000);

	it("stops a reply that a later load brings", async () => {
		const done = dataFor(treeWith([], { content: "done", interrupted: true }));
		const { screen, stopButton, deleted } = await open(done);
		await deleted();
		await deleted(data());
		await expect.element(screen.getByText("half a reply")).toBeInTheDocument();
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(stopButton()).toBeNull();
		expect(FakeReplyStream.opened).toHaveLength(0);
		screen.unmount();
	});
});

describe("after a chat was deleted elsewhere", () => {
	const answered = () =>
		dataFor(
			treeWith([{ type: "finalAnswer", text: "done" }], { content: "done", interrupted: true })
		);
	const button = (screen: Awaited<ReturnType<typeof open>>["screen"], selector: string) =>
		screen.container.querySelector<HTMLButtonElement>(selector);

	it("sends nothing, and keeps the text in the box", async () => {
		const { screen, stopButton, deleted } = await open(answered());
		const box = screen.container.querySelector("textarea") as HTMLTextAreaElement;
		await userEvent.fill(box, "another question");
		await deleted();
		box.focus();
		await userEvent.keyboard("{Enter}");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(box.value).toBe("another question");
		expect(box.disabled).toBe(false);
		expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
		expect(stopButton()).toBeNull();
		const send = button(screen, 'button[name="submit"]');
		expect(send?.disabled).toBe(true);
		expect(send?.title).toBe("This chat was deleted.");
		expect(screen.container.querySelector("#chat-deleted-reason")?.textContent?.trim()).toBe(
			"This chat was deleted."
		);
		expect(button(screen, '[data-testid="msg-action-retry"]')).toBeNull();
		expect(button(screen, 'button[title="Edit"]')).toBeNull();
		screen.unmount();
	});

	it("keeps an edit that was open", async () => {
		const { screen, deleted } = await open(answered());
		await vi.waitFor(() => expect(button(screen, 'button[title="Edit"]')).not.toBeNull());
		button(screen, 'button[title="Edit"]')?.click();
		const edit = () => [...screen.container.querySelectorAll("textarea")].find((t) => t.required);
		await vi.waitFor(() => expect(edit()).toBeDefined());
		await userEvent.fill(edit() as HTMLTextAreaElement, "save it elsewhere");
		await deleted();
		const form = edit()?.closest("form") as HTMLFormElement;
		expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
		form.requestSubmit();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(edit()?.value).toBe("save it elsewhere");
		screen.unmount();
	});
});

describe("Stop on a reloaded page with a waiting approval", () => {
	it("refreshes once the stopped turn is saved, so the card closes", async () => {
		const { screen, allow, stop, calls } = await mount();
		appNavigation().invalidate.mockImplementation(async () => {
			// A refresh before the turn is saved would bring back the running turn.
			await screen.rerender({
				data: dataFor(
					saved
						? treeWith([running, request, stopped], { interrupted: true })
						: treeWith([running, request])
				),
			} as never);
		});
		await stop();
		// Still running on the server: asked again, and not refreshed yet.
		await vi.waitFor(() =>
			expect(calls("/conversations/c1/messages?leaf=a0&limit=1")).toBeGreaterThan(1)
		);
		expect(appNavigation().invalidate).not.toHaveBeenCalled();
		saved = true;
		await vi.waitFor(() => expect(allow()).toBeUndefined(), { timeout: 8000 });
		await expect.element(screen.getByText("Cancelled with the response")).toBeInTheDocument();
		screen.unmount();
	});

	it("follows the turn again, with Stop back, when the stop never gets through", async () => {
		const { screen, stop, calls } = await mount();
		appNavigation().invalidate.mockImplementation(async () => {
			// The server never heard of the stop: the turn runs on, card and all.
			await screen.rerender({ data: dataFor(treeWith([running, request])) } as never);
		});
		stopStatus = 500;
		const followed = FakeReplyStream.opened.length;
		await stop();
		await vi.waitFor(() => expect(calls("/messages/a0/stop")).toBe(4), { timeout: 8000 });
		await vi.waitFor(() => expect(FakeReplyStream.opened.length).toBe(followed + 1));
		await vi.waitFor(() =>
			expect(screen.container.querySelector(".stop-generating-btn")).not.toBeNull()
		);
		screen.unmount();
	});

	it("keeps a send made during the stop request streaming on screen", async () => {
		await (
			browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }
		).viewport(1000, 800);
		const { screen, stop, calls } = await mount();
		saved = true;
		let release = () => {};
		stopHeld = new Promise((ok) => (release = ok));
		// A refresh loads the server as it is then: the new turn, still empty, once it was sent.
		let refreshed = 0;
		appNavigation().invalidate.mockImplementation(async () => {
			refreshed++;
			await screen.rerender({ data: dataFor(treeWith([running], { interrupted: true })) } as never);
		});
		await stop();
		const box = screen.container.querySelector("textarea") as HTMLTextAreaElement;
		await userEvent.fill(box, "another question");
		await userEvent.keyboard("{Enter}");
		release();
		await vi.waitFor(() => expect(reply()).toBeDefined(), { timeout: 8000 });
		say("The first words");
		await expect.element(screen.getByText("The first words")).toBeInTheDocument();
		// Everything the stop was going to do has been done by now.
		await vi.waitFor(() => expect(refreshed).toBe(1));
		say(" and the rest");
		await expect.element(screen.getByText("The first words and the rest")).toBeInTheDocument();
		expect(calls("/conversations/c1/messages")).toBe(1);
		screen.unmount();
	});

	it("that never got through is not counted against a later send", async () => {
		const { screen, stop, calls } = await mount();
		// The turn ended meanwhile, so the next message can be sent.
		appNavigation().invalidate.mockImplementation(async () => {
			const done = [
				{ type: "finalAnswer", text: "done" },
				{ type: "status", status: "finished" },
			];
			await screen.rerender({ data: dataFor(treeWith(done, { content: "done" })) } as never);
		});
		stopStatus = 500;
		await stop();
		await vi.waitFor(() => expect(calls("/messages/a0/stop")).toBe(4), { timeout: 8000 });
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		const box = screen.container.querySelector("textarea") as HTMLTextAreaElement;
		await userEvent.fill(box, "another question");
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(reply()).toBeDefined(), { timeout: 8000 });
		say("The first words");
		await expect.element(screen.getByText("The first words")).toBeInTheDocument();
		appNavigation().invalidate.mockClear();
		// Its stream is cut by opening this chat again: nothing to refresh over that.
		const to = { params: { id: "c1" }, route: { id: "/conversation/[id]" } };
		for (const [guard] of appNavigation().beforeNavigate.mock.calls as unknown as [
			(navigation: unknown) => void,
		][])
			guard({ type: "link", to, complete: new Promise(() => {}) });
		await new Promise((ok) => setTimeout(ok, 300));
		expect(appNavigation().invalidate).not.toHaveBeenCalled();
		screen.unmount();
	});
});

/** The stream the mounted page follows. */
const followedStream = () =>
	vi.waitFor(() => {
		const stream = FakeReplyStream.opened.at(-1);
		if (!stream) throw new Error("no stream yet");
		return stream;
	});

/** The approval answered, the turn running again, and its first words. */
function carryOn(stream: FakeReplyStream) {
	stream.emit(
		"elicitation",
		{
			type: "elicitation",
			subtype: "resolved",
			id: stopped.elicitationId,
			afterPart: 0,
			elicitation: {
				elicitationId: stopped.elicitationId,
				action: "accept",
				resolution: "user",
			},
		},
		1
	);
	stream.replay("");
	sayNext(stream, "Saved it.", 2);
}

/** Text, and an event after it: in raw mode the next one is what shows the text. */
function sayNext(stream: FakeReplyStream, text: string, id: number) {
	stream.delta(text, id);
	const keepAlive = {
		type: "status",
		id: "status",
		afterPart: 1,
		status: { status: "keepAlive" },
	};
	setTimeout(() => stream.emit("status", keepAlive), 150);
}

const posted = () =>
	vi
		.mocked(fetch)
		.mock.calls.filter(([, init]) => init?.method === "POST")
		.map(([url]) => String(url));

describe("a followed reply", () => {
	it("is stopped at the last event that was drawn", async () => {
		const { screen, stop } = await mount();
		saved = true;
		const stream = await followedStream();
		carryOn(stream);
		await expect.element(screen.getByText("Saved it.")).toBeInTheDocument();
		sayNext(stream, " And more.", 3);
		await expect.element(screen.getByText("Saved it. And more.")).toBeInTheDocument();
		await stop();
		await vi.waitFor(() => expect(stopBodies).toEqual([{ lastEvent: 3 }]));
		screen.unmount();
	});

	it("goes on here when the approval is answered elsewhere, with nothing posted", async () => {
		const { screen, allow } = await mount();
		carryOn(await followedStream());
		await expect.element(screen.getByText("Saved it.")).toBeInTheDocument();
		await vi.waitFor(() => expect(allow()).toBeUndefined());
		expect(posted()).toEqual([]);
		screen.unmount();
	});

	it("goes on after an answer given here, which only answers", async () => {
		const { screen, allow } = await mount();
		const stream = await followedStream();
		allow()?.click();
		await vi.waitFor(() =>
			expect(posted()).toEqual([
				expect.stringMatching(
					new RegExp(`/api/v3/conversations/c1/approvals/${stopped.elicitationId}$`)
				),
			])
		);
		carryOn(stream);
		await expect.element(screen.getByText("Saved it.")).toBeInTheDocument();
		// The server resumes: no send from here, and no second stream.
		expect(posted()).toHaveLength(1);
		expect(FakeReplyStream.opened).toHaveLength(1);
		screen.unmount();
	});

	it("is read again now and then when the stream is refused, then followed", async () => {
		FakeReplyStream.onOpen = (stream) => {
			if (FakeReplyStream.opened.length === 1) stream.fail("refused");
		};
		const { screen } = await mount();
		appNavigation().invalidate.mockImplementation(async () => {
			await screen.rerender({
				data: dataFor(treeWith([running, request], { content: "Read again." })),
			} as never);
		});
		await new Promise((ok) => setTimeout(ok, 1500));
		// Not at once: a refusal would only be met again.
		expect(FakeReplyStream.opened).toHaveLength(1);
		expect(appNavigation().invalidate).not.toHaveBeenCalled();
		await expect.element(screen.getByText("Read again."), { timeout: 8000 }).toBeInTheDocument();
		await vi.waitFor(() => expect(FakeReplyStream.opened).toHaveLength(2));
		screen.unmount();
	});
});

const approval = (elicitationId: string, message: string, state: "running" | "awaiting_input") => [
	{ type: "turnState", state, serverNow: t.getTime() },
	{ ...request, request: { ...request.request, elicitationId, message } },
];
/** An earlier reply and the last one, on two branches. */
const twoReplies = (earlier: unknown[], last: unknown[]) => [
	{ ...treeWith([])[0], children: ["e0", "a0"] },
	{ ...treeWith(earlier)[1], id: "e0", generationId: "ge" },
	{ ...treeWith(last)[1] },
];
const earlierId = "22222222-2222-4222-8222-222222222222";

describe("answering an earlier reply while the page follows the last one", () => {
	const earlier = approval(earlierId, "Earlier", "awaiting_input");
	const parked = approval(request.request.elicitationId, "Last", "awaiting_input");

	async function answered() {
		const mounted = await mount();
		await mounted.screen.rerender({ data: dataFor(twoReplies(earlier, parked)) } as never);
		await vi.waitFor(() => expect(FakeReplyStream.opened.at(-1)?.url).toContain("/a0/"));
		appNavigation().invalidate.mockImplementation(async () => {
			await mounted.screen.rerender({ data: dataFor(twoReplies(earlier, parked)) } as never);
		});
		const { answeredReply } = await import("#lib/stores/answeredReply.ts");
		answeredReply.set({ conversationId: "c1", messageId: "e0" });
		await vi.waitFor(() => expect(FakeReplyStream.opened.at(-1)?.url).toContain("/e0/"));
		return mounted;
	}

	const resumed = () =>
		dataFor(twoReplies(approval(earlierId, "Earlier", "running"), parked)) as never;

	it("follows the answered one, with Stop while it runs, then the last one again", async () => {
		const { screen } = await answered();
		appNavigation().invalidate.mockImplementation(async () => {});
		await screen.rerender({ data: resumed() });
		await vi.waitFor(() =>
			expect(screen.container.querySelector(".stop-generating-btn")).not.toBeNull()
		);
		const done = [{ type: "turnState", state: "done", serverNow: t.getTime() }];
		await screen.rerender({ data: dataFor(twoReplies(done, parked)) } as never);
		await vi.waitFor(() => expect(FakeReplyStream.opened.at(-1)?.url).toContain("/a0/"));
		await vi.waitFor(() =>
			expect(screen.container.querySelector(".stop-generating-btn")).toBeNull()
		);
		screen.unmount();
	});

	it("stops every unfinished reply of the chat", async () => {
		const { screen, stop, calls } = await answered();
		appNavigation().invalidate.mockImplementation(async () => {});
		await screen.rerender({ data: resumed() });
		saved = true;
		await stop();
		await vi.waitFor(() => expect(calls("/messages/e0/stop")).toBe(1));
		await vi.waitFor(() => expect(calls("/messages/a0/stop")).toBe(1));
		screen.unmount();
	});
});

describe("an earlier reply that is still running", () => {
	const writing = [{ type: "turnState", state: "running", serverNow: t.getTime() }];
	const done = [{ type: "turnState", state: "done", serverNow: t.getTime() }];
	const parked = approval(request.request.elicitationId, "Last", "awaiting_input");
	const stopButton = (container: Element) => container.querySelector(".stop-generating-btn");
	const followedUrl = () => FakeReplyStream.opened.at(-1)?.url;

	it("is still followed after the last reply is answered too", async () => {
		const { screen } = await mount();
		const data = () => dataFor(twoReplies(writing, parked)) as never;
		appNavigation().invalidate.mockImplementation(async () => {
			await screen.rerender({ data: data() });
		});
		await screen.rerender({ data: data() });
		await vi.waitFor(() => expect(followedUrl()).toContain("/e0/"));
		const { answeredReply } = await import("#lib/stores/answeredReply.ts");
		answeredReply.set({ conversationId: "c1", messageId: "a0" });
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		await vi.waitFor(() => expect(followedUrl()).toContain("/e0/"));
		await vi.waitFor(() => expect(stopButton(screen.container)).not.toBeNull());
		screen.unmount();
	});

	it("is followed on a reloaded page, with Stop, until it ends", async () => {
		const { screen } = await mount();
		appNavigation().invalidate.mockImplementation(async () => {});
		await screen.rerender({ data: dataFor(twoReplies(writing, done)) } as never);
		await vi.waitFor(() => expect(followedUrl()).toContain("/e0/"));
		await vi.waitFor(() => expect(stopButton(screen.container)).not.toBeNull());
		const opened = FakeReplyStream.opened.length;
		await screen.rerender({ data: dataFor(twoReplies(done, done)) } as never);
		await vi.waitFor(() => expect(stopButton(screen.container)).toBeNull());
		await new Promise((ok) => setTimeout(ok, 300));
		expect(FakeReplyStream.opened).toHaveLength(opened);
		screen.unmount();
	});

	it("that is gone does not make Stop report a failure", async () => {
		const { screen, stop, calls } = await mount();
		appNavigation().invalidate.mockImplementation(async () => {});
		await screen.rerender({ data: dataFor(twoReplies(writing, writing)) } as never);
		await vi.waitFor(() => expect(followedUrl()).toContain("/a0/"));
		saved = true;
		earlierStopStatus = 404;
		const { error } = await import("#lib/stores/errors.ts");
		error.set(undefined);
		await stop();
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled(), {
			timeout: 8000,
		});
		expect(calls("/messages/e0/stop")).toBe(1);
		expect(calls("/messages/a0/stop")).toBe(1);
		expect(get(error)).toBeUndefined();
		screen.unmount();
	});
});
