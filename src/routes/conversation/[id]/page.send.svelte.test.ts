import ConversationPage from "./+page.svelte";
import {
	renderWithApp,
	appNavigation,
	setPage,
	unmountRendered,
} from "#lib/components/__tests__/renderWithApp.ts";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { get, writable } from "svelte/store";
import { page as browserPage } from "vitest/browser";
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
	fakeReplies,
	finished,
	problem,
	running,
	type ReplyScript,
} from "#lib/components/__tests__/fakeSendApi.ts";
import { FakeReplyStream } from "#lib/components/__tests__/fakeReplyStream.ts";
import { sendRetry, type SendRequest } from "#lib/utils/apiSend.ts";
import { pendingComposerPayload } from "#lib/stores/pendingComposerPayload.ts";
import { error } from "#lib/stores/errors.ts";
import { m } from "#lib/paraglide/messages.js";

/** What the page sends over `/api/v3`, and what it does with each way the server can answer. */
vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));
vi.mock("#lib/stores/mcpServers.ts", async () => {
	const { writable } = await import("svelte/store");
	const { vi } = await import("vitest");
	return {
		allMcpServers: writable([]),
		selectedServerIds: writable(new Set<string>()),
		enabledServers: writable([]),
		enabledServersCount: writable(0),
		mcpServersLoaded: writable(true),
		toggleServer: vi.fn(),
		disableAllServers: vi.fn(),
		healthCheckServer: vi.fn(async () => ({ status: "unknown" })),
	};
});
vi.mock("#lib/stores/mcpConnectors.ts", async () => {
	const { writable } = await import("svelte/store");
	const { vi } = await import("vitest");
	return {
		connectors: writable([]),
		connectorsLoaded: writable(true),
		connectorsFailed: writable(false),
		selectedConnectorIds: writable(new Set<string>()),
		enabledConnectors: writable([]),
		enabledConnectorsCount: writable(0),
		totalEnabledMcpCount: writable(0),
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
const message = (
	id: string,
	from: string,
	content: string,
	ancestors: string[],
	children: string[],
	extra: object = {}
) => ({ id, from, content, ancestors, children, createdAt: t, updatedAt: t, ...extra });
const done = {
	updates: [
		{ type: "finalAnswer", text: "answer" },
		{ type: "status", status: "finished" },
	],
};
const data = () => ({
	models: [model],
	oldModels: [],
	model: "m",
	title: "Chat",
	rootMessageId: "s0",
	messages: [
		message("s0", "system", "", [], ["u0"]),
		message("u0", "user", "one", ["s0"], ["a0"], {
			files: [{ type: "hash", name: "old.txt", value: "abc", mime: "text/plain" }],
		}),
		message("a0", "assistant", "answer", ["s0", "u0"], [], done),
	],
	knowledgeBases: [],
	prunedArtifactVersions: [],
	turnState: null,
});

let posts: SendRequest[];
let stops: string[];
/** Each stop call as it was made. */
let stopCalls: { id: string; keepalive?: boolean; body: unknown }[];
let requests: string[];
let stopAnswer: () => Response;
let respond: (post: SendRequest) => Response | ReplyScript | Promise<Response | ReplyScript>;
let patch: (signal?: AbortSignal | null) => Response | Promise<Response>;

beforeEach(() => {
	localStorage.clear();
	error.set(undefined);
	posts = [];
	stops = [];
	stopCalls = [];
	requests = [];
	stopAnswer = () => Response.json({});
	respond = () => finished("ok");
	patch = () => new Response(null, { status: 204 });
	vi.stubGlobal("EventSource", fakeReplies());
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			requests.push(`${method} ${url}`);
			const stop = url.match(/\/messages\/([^/]+)\/stop$/);
			if (stop) {
				stops.push(stop[1]);
				stopCalls.push({
					id: stop[1],
					keepalive: init?.keepalive,
					body: JSON.parse(String(init?.body)),
				});
				return stopAnswer();
			}
			if (url.includes("/messages?leaf=u0")) {
				return Response.json({ items: [{ files: [{ fileId: "f1", versionId: "v1" }] }] });
			}
			// No reply of a send is found by the lookup after it.
			if (url.includes("/messages?leaf=")) return problem(404, "not_found");
			if (url.endsWith("/conversations/c1/messages") && method === "POST") {
				const body = JSON.parse(String(init?.body)) as SendRequest;
				posts.push(body);
				return answerSend(body, respond(body));
			}
			if (url.endsWith("/api/v3/uploads")) {
				return new Response(null, { status: 201, headers: { location: "/api/v3/uploads/up1" } });
			}
			if (method === "PATCH") return patch(init?.signal);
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
	const overrides = { params: { id: "c1" }, route: { id: "/conversation/[id]" }, data: {} };
	setPage(overrides);
	const store = newConversationsStore();
	store.prepend({ id: "c1", title: "Chat", model: "m", updatedAt: new Date() });
	const screen = await renderWithApp(ConversationPage, { data: data() } as never, {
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
	const attach = async (name: string, content = "x") => {
		pendingComposerPayload.set({ files: [new File([content], name, { type: "text/plain" })] });
		await vi.waitFor(() => expect(screen.container.textContent).toContain(name));
	};
	const stop = async () => {
		const button = await vi.waitFor(() => {
			const found = screen.container.querySelector(".stop-generating-btn");
			if (!found) throw new Error("no stop button");
			return found as HTMLButtonElement;
		});
		button.click();
	};
	return { screen, box, type, attach, stop };
}

const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

describe("what a send carries", () => {
	it("names the parent, proposes both ids, says it runs Python, and uploads the files first", async () => {
		const { type, attach, screen } = await mount();
		await attach("notes.txt");
		await attach("empty.txt", "");

		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));

		expect(posts[0]).toMatchObject({
			mode: "send",
			parentId: "a0",
			text: "two",
			uploads: ["up1"],
			abilities: ["python"],
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		});
		expect(posts[0].replyId).not.toBe(posts[0].messageId);
		// The empty file is left out, as the server always dropped it.
		expect(requests.filter((r) => r.startsWith("POST /api/v3/uploads"))).toHaveLength(1);
		await expect.element(screen.getByText("ok", { exact: true })).toBeInTheDocument();
		expect(FakeReplyStream.opened[0].url).toContain(`/messages/${posts[0].replyId}/events?after=0`);
	});

	it("names an edited message's files by their ids", async () => {
		const { screen } = await mount();
		const edit = await vi.waitFor(() => {
			const found = screen.container.querySelector<HTMLButtonElement>(
				`button[title="${m["chat.message.edit"]()}"]`
			);
			if (!found) throw new Error("no edit button");
			return found;
		});
		edit.click();
		const field = await vi.waitFor(() => {
			const found = screen.container.querySelector<HTMLTextAreaElement>("form textarea[rows='5']");
			if (!found) throw new Error("no edit form");
			return found;
		});
		field.value = "uno";
		field.form?.requestSubmit();

		await vi.waitFor(() => expect(posts).toHaveLength(1));
		expect(posts[0]).toMatchObject({
			mode: "edit",
			targetId: "u0",
			text: "uno",
			files: [{ fileId: "f1", versionId: "v1" }],
		});
		expect(posts[0]).not.toHaveProperty("parentId");
	});
});

describe("Stop before the server has answered", () => {
	it("stops the reply as soon as the message is there, and follows nothing", async () => {
		const { type, stop } = await mount();
		let answer = () => {};
		respond = () => new Promise((resolve) => (answer = () => resolve(running())));

		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await stop();
		await settle();
		expect(stops).toEqual([]);
		answer();

		await vi.waitFor(() => expect(stops).toEqual([posts[0].replyId]));
		await settle();
		expect(FakeReplyStream.opened).toHaveLength(0);
		expect(posts).toHaveLength(1);
	});

	it("cancels files that are still going up and gives back the text and the files", async () => {
		const { type, attach, stop, box, screen } = await mount();
		let aborted = false;
		patch = (signal) =>
			new Promise((_, reject) =>
				signal?.addEventListener("abort", () => {
					aborted = true;
					reject(new DOMException("aborted", "AbortError"));
				})
			);
		await attach("notes.txt");

		type("two");
		await vi.waitFor(() => expect(requests).toContain("PATCH /api/v3/uploads/up1"));
		await stop();

		await vi.waitFor(() => expect(box().value).toBe("two"));
		expect(aborted).toBe(true);
		expect(screen.container.textContent).toContain("notes.txt");
		await settle();
		expect(posts).toEqual([]);
		expect(stops).toEqual([]);
		expect(requests).toContain("DELETE /api/v3/uploads/up1");
		expect(get(error)).toBeUndefined();
	});
});

describe("Stop on a send that fails", () => {
	/** A send whose answer is given when the returned function is called, with Stop pressed. */
	async function stopped() {
		let answer: (response: Response) => void = () => {};
		respond = () => new Promise<Response>((resolve) => (answer = resolve));
		const page = await mount();
		page.type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await page.stop();
		return { ...page, answer: (response: Response) => answer(response) };
	}

	it.each([
		["said to be unavailable", () => problem(503, "unavailable")],
		["lost at a proxy", () => new Response("", { status: 502 })],
	])("is sent when the answer was %s: the server may yet run it", async (_, response) => {
		stopAnswer = () => problem(404, "not_found");
		const { answer, box } = await stopped();

		answer(response());

		await vi.waitFor(() => expect(stops).toEqual([posts[0].replyId]));
		expect(stopCalls[0].body).toEqual({ lastEvent: 0 });
		await vi.waitFor(() => expect(box().value).toBe("two"));
		await settle(500);
		// Nothing to stop is no failure: not tried again, and nothing said about it.
		expect(stops).toHaveLength(1);
		expect(get(error)).not.toBe(m["chat.page.stop_failed"]());
	});

	it("is not sent when the server refused the send", async () => {
		const { answer, box } = await stopped();

		answer(problem(429, "rate_limited"));

		await vi.waitFor(() => expect(box().value).toBe("two"));
		await settle(300);
		expect(stops).toEqual([]);
	});
});

describe("a send that fails", () => {
	it("because a file was refused gives back the text and the files, and says why", async () => {
		const { type, attach, box, screen } = await mount();
		patch = () => problem(415, "unsupported_file_type", "Not a file it takes.");
		await attach("notes.txt");

		type("two");

		await vi.waitFor(() => expect(get(error)).toBe("Not a file it takes."));
		expect(box().value).toBe("two");
		expect(screen.container.textContent).toContain("notes.txt");
		expect(posts).toEqual([]);
	});

	it("because the model is gone says so beside the composer", async () => {
		const { type, box, screen } = await mount();
		respond = () => problem(410, "model_gone", "Model not available anymore");

		type("two");

		await vi.waitFor(() =>
			expect(screen.container.querySelector('[data-testid="model-gone"]')).not.toBeNull()
		);
		expect(box().value).toBe("two");
	});

	it("because the reply was deleted is not taken for a gone model", async () => {
		const { type, screen } = await mount();
		respond = () => problem(410, "gone", "The reply to this message was deleted.");

		type("two");

		await vi.waitFor(() => expect(get(error)).toBe("The reply to this message was deleted."));
		expect(screen.container.querySelector('[data-testid="model-gone"]')).toBeNull();
	});

	it("because no answer came is repeated with the same ids", async () => {
		const { type, screen } = await mount();
		let first = true;
		respond = () => {
			if (!first) return finished("ok");
			first = false;
			throw new TypeError("Failed to fetch");
		};

		type("two");

		await expect.element(screen.getByText("ok", { exact: true })).toBeInTheDocument();
		expect(posts).toHaveLength(2);
		expect(posts[1]).toEqual(posts[0]);
		expect(get(error)).toBeUndefined();
		expect(appNavigation().invalidate).toHaveBeenCalled();
	});
});

const pageHide = () => window.dispatchEvent(new PageTransitionEvent("pagehide"));
const deletes = () => requests.filter((r) => r.startsWith("DELETE /api/v3/uploads/"));

describe("the files of a message that went out", () => {
	it.each([
		["got no answer", () => new TypeError("Failed to fetch")],
		["was cut off", () => new DOMException("aborted", "AbortError")],
	])("are left to the server when the send %s", async (_, failure) => {
		sendRetry.delaysMs = [0];
		respond = () => {
			throw failure();
		};
		const { type, attach } = await mount();
		await attach("notes.txt");

		type("two");

		await vi.waitFor(() => expect(posts.length).toBeGreaterThan(0));
		await settle(300);
		pageHide();
		expect(deletes()).toEqual([]);
	});

	it("are removed when the server refuses the send", async () => {
		respond = () => problem(409, "limit_reached", "This chat is full.");
		const { type, attach } = await mount();
		await attach("notes.txt");

		type("two");

		await vi.waitFor(() => expect(deletes()).toEqual(["DELETE /api/v3/uploads/up1"]));
	});
});

describe("closing the page", () => {
	it("removes the files still going up", async () => {
		patch = () => new Promise(() => {});
		const { type, attach } = await mount();
		await attach("notes.txt");
		type("two");
		await vi.waitFor(() => expect(requests).toContain("PATCH /api/v3/uploads/up1"));

		pageHide();

		expect(deletes()).toEqual(["DELETE /api/v3/uploads/up1"]);
	});

	it("sends a Stop that still waits for its send's answer, and only then", async () => {
		const { type, stop } = await mount();
		let answer = () => {};
		respond = () => new Promise((resolve) => (answer = () => resolve(running())));
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await stop();

		pageHide();

		expect(stopCalls).toEqual([{ id: posts[0].replyId, keepalive: true, body: { lastEvent: 0 } }]);
		answer();
		await vi.waitFor(() => expect(stopCalls).toHaveLength(2));
		await settle();
		pageHide();
		expect(stopCalls).toHaveLength(2);
	});
});
