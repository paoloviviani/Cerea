import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { page as browserPage } from "vitest/browser";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import NeedsYouInbox from "./NeedsYouInbox.svelte";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { MessageElicitationUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { livePage } from "./codeNavPage.svelte";
import { fakeEventFeed } from "#lib/stores/__tests__/fakeEventFeed.ts";
import { flushSync } from "svelte";

vi.mock("$app/state", async () => {
	const { livePage } = await import("./codeNavPage.svelte");
	return {
		page: livePage,
		navigating: { from: null, to: null, type: null, willUnload: false, delta: undefined },
		updated: { current: false, check: async () => false },
	};
});

const EXPANDED_KEY = "code.inbox.expanded";

/**
 * The machines are fakes: `listPendingApprovals` answers per device from the
 * test's own fixtures, replies only record their calls, and each session's
 * tail stream yields whatever resolved frames the test configured before
 * hanging until abort. What is under test is the inbox's own decisions:
 * what it lists, what it answers with, where each item links, and what makes
 * an ask vanish.
 */
const fake = vi.hoisted(() => ({
	pendingByDevice: {} as Record<string, { permissions: unknown[]; questions: unknown[] }>,
	permissionCalls: [] as unknown[][],
	questionCalls: [] as unknown[][],
	streamFrames: {} as Record<string, unknown[]>,
	/** The sessions whose stream was opened, in order. */
	followed: [] as string[],
	/** Held until the test releases it, so presence can be asserted first. */
	streamGate: null as null | (() => void),
	/** Each subagent's own transcript, by session id (MOCK of the timeline route). */
	timelines: {} as Record<string, unknown[]>,
	/** Root modes by session id (MOCK of the agent snapshot read); absent means allow. */
	rootModes: {} as Record<string, string>,
	/** When true the snapshot read fails, so the mode is unknown. */
	failAgent: false,
}));

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listPendingApprovals: async (deviceId: string) =>
		JSON.parse(
			JSON.stringify(fake.pendingByDevice[deviceId] ?? { permissions: [], questions: [] })
		),
	fetchSubagentTimeline: async (_device: string, _root: string, child: string) => ({
		updates: fake.timelines[child] ?? [],
	}),
	respondPermission: async (...args: unknown[]) => {
		fake.permissionCalls.push(args);
		return { ok: true };
	},
	respondQuestion: async (...args: unknown[]) => {
		fake.questionCalls.push(args);
		return { ok: true };
	},
	getAgent: async (_device: string, agent: string) => {
		if (fake.failAgent) throw new Error("no snapshot");
		return { agent: { permissionMode: fake.rootModes[agent] ?? "allow" } };
	},
}));

vi.mock("#lib/codeAgentStream.ts", () => ({
	agentStreamUrl: () => "",
	async *codeAgentStream(_device: string, agent: string, signal: AbortSignal) {
		fake.followed.push(agent);
		if ((fake.streamFrames[agent] ?? []).length > 0) {
			// Held until the test asserts presence first — a stream that
			// resolves instantly would clear the item before any assertion
			// could observe it.
			await new Promise<void>((resolve) => {
				fake.streamGate = resolve;
				signal.addEventListener("abort", () => resolve());
			});
		}
		for (const frame of fake.streamFrames[agent] ?? []) yield frame;
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
	},
}));

function permission(sessionId = "a1", requestId = "perm-1", over: Record<string, unknown> = {}) {
	return {
		sessionId,
		workspaceId: "w1",
		sessionTitle: "Build it",
		request: {
			id: requestId,
			sessionId,
			tool: "bash",
			title: "Run the tests",
			patterns: [],
			metadata: {},
			always: [],
		},
		...over,
	};
}

function question(sessionId = "a2", requestId = "que-1") {
	return {
		sessionId,
		workspaceId: "w1",
		sessionTitle: "Second",
		request: {
			id: requestId,
			questions: [
				{ question: "Which package manager?", options: [{ label: "npm" }, { label: "pnpm" }] },
			],
		},
	};
}

/** Mounted expanded unless a test says otherwise: most of these tests are about
 * the cards, which the bar only shows once opened. */
function mount(
	device = { id: "d1", name: "Box", status: "paired", online: true },
	expanded = true
) {
	if (expanded) sessionStorage.setItem(EXPANDED_KEY, "1");
	codeDeviceList.devices = [device] as typeof codeDeviceList.devices;
	codeDeviceList.loading = false;
	return renderWithApp(NeedsYouInbox);
}

const inbox = () => document.body.querySelector('[data-testid="needs-you-inbox"]');

afterEach(async () => {
	await unmountRendered();
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

beforeEach(() => {
	// The browse source (ADR 0116) answers "nothing pending" unless a test says otherwise.
	vi.stubGlobal(
		"fetch",
		async () =>
			new Response(JSON.stringify({ approvals: [] }), {
				headers: { "content-type": "application/json" },
			})
	);
	fake.pendingByDevice = {};
	fake.permissionCalls = [];
	fake.questionCalls = [];
	fake.streamFrames = {};
	fake.followed = [];
	fake.streamGate = null;
	fake.timelines = {};
	fake.rootModes = {};
	fake.failAgent = false;
	codeDeviceList.devices = [];
	codeDeviceList.loading = false;
	document.body.innerHTML = "";
	sessionStorage.clear();
	livePage.url = new URL("http://localhost:3000/code");
});

describe("NeedsYouInbox", () => {
	it("renders nothing when nothing is pending", async () => {
		fake.pendingByDevice = { d1: { permissions: [], questions: [] } };
		await browserPage.viewport(1200, 800);
		await mount();
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(inbox()).toBeNull();
	});

	it("lists a permission on desktop with its context, answers once, and deep-links it", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission()], questions: [] } };
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByTestId("needs-you-inbox")).toBeVisible();
		await expect.element(screen.getByTestId("needs-you-item")).toBeVisible();
		expect(inbox()?.textContent).toContain("Build it");
		expect(inbox()?.textContent).toContain("Box");
		expect(inbox()?.textContent).toContain("bash");

		const link = inbox()?.querySelector('a[href*="agent=a1"]');
		expect(link?.getAttribute("href")).toContain("device=d1");
		expect(link?.getAttribute("href")).toContain("ws=w1");

		await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
		await screen.getByRole("button", { name: "Allow once" }).click();
		await vi.waitFor(() => expect(fake.permissionCalls).toEqual([["d1", "a1", "perm-1", "once"]]));
		await vi.waitFor(() => expect(inbox()).toBeNull());
	});

	it("answers a relay card with the ticket it carried (ADR 0121), and any other as before", async () => {
		const relayItem = permission("a1", "gp_relay", {
			request: {
				id: "gp_relay",
				sessionId: "a1",
				tool: "session_send",
				title: "x",
				patterns: [],
				always: [],
				metadata: {
					relay: {
						approvable: true,
						ticket: "a1b2c3hash",
						op: "send",
						hop: 1,
						caller: { computer: "Desk", workspace: "api", session: "Migrate" },
						target: { computer: "Laptop", workspace: "site", session: "Docs" },
						text: "please review",
					},
				},
			},
		});
		fake.pendingByDevice = { d1: { permissions: [relayItem], questions: [] } };
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
		await screen.getByRole("button", { name: "Allow once" }).click();
		await vi.waitFor(() =>
			expect(fake.permissionCalls).toEqual([
				["d1", "a1", "gp_relay", "once", undefined, "a1b2c3hash"],
			])
		);
	});

	it("lists and answers the same permission on a phone viewport", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission()], questions: [] } };
		await browserPage.viewport(400, 800);
		const screen = await mount();
		await expect.element(screen.getByTestId("needs-you-inbox")).toBeVisible();
		await screen.getByRole("button", { name: "Allow once" }).click();
		await vi.waitFor(() => expect(fake.permissionCalls).toEqual([["d1", "a1", "perm-1", "once"]]));
		await vi.waitFor(() => expect(inbox()).toBeNull());
	});

	it("lists a question with the shared question card and declines it", async () => {
		fake.pendingByDevice = { d1: { permissions: [], questions: [question()] } };
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByTestId("needs-you-inbox")).toBeVisible();
		await expect.element(screen.getByText("Which package manager?")).toBeVisible();
		await expect.element(screen.getByText("npm", { exact: true })).toBeVisible();
		await screen.getByRole("button", { name: "Skip" }).click();
		await vi.waitFor(() =>
			expect(fake.questionCalls).toEqual([["d1", "a2", "que-1", "decline", undefined]])
		);
		await vi.waitFor(() => expect(inbox()).toBeNull());
	});

	it("vanishes an ask answered on the agent card, through its tail stream", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission()], questions: [] } };
		fake.streamFrames = {
			a1: [
				{
					type: MessageUpdateType.Elicitation,
					subtype: MessageElicitationUpdateType.Resolved,
					elicitationId: "perm-1",
					action: "accept",
					resolution: "user",
				},
			],
		};
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByTestId("needs-you-inbox")).toBeVisible();
		// No click anywhere: releasing the held resolved frame on the
		// session's own stream is what clears it — the answer given on the
		// agent card.
		await vi.waitFor(() => expect(fake.streamGate).not.toBeNull());
		fake.streamGate?.();
		await vi.waitFor(() => expect(inbox()).toBeNull(), { timeout: 5000 });
		expect(fake.permissionCalls).toEqual([]);
	});

	it("follows a session again after its stream resets", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission()], questions: [] } };
		fake.streamFrames = { a1: [{ type: "reset" }] };
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByTestId("needs-you-inbox")).toBeVisible();

		await vi.waitFor(() => expect(fake.streamGate).not.toBeNull());
		// The stream opened after this one is held too, so it resets only once.
		fake.streamGate?.();

		await vi.waitFor(() => expect(fake.followed).toEqual(["a1", "a1"]));
	});

	it("answers a subagent's ask through its root and links at the child", async () => {
		fake.pendingByDevice = {
			d1: { permissions: [permission("child-1", "perm-9", { rootId: "root-1" })], questions: [] },
		};
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByTestId("needs-you-inbox")).toBeVisible();
		expect(inbox()?.querySelector('a[href*="agent=child-1"]')).not.toBeNull();
		await screen.getByRole("button", { name: "Allow once" }).click();
		await vi.waitFor(() =>
			expect(fake.permissionCalls).toEqual([["d1", "root-1", "perm-9", "once", "child-1"]])
		);
		await vi.waitFor(() => expect(inbox()).toBeNull());
	});
});

describe("NeedsYouInbox Always allow", () => {
	const withPolicy = (max: Record<string, string>) => ({
		id: "d1",
		name: "Box",
		status: "paired",
		online: true,
		policy: { workspaceRoots: [], allowFreeModels: false, permission: { max } },
	});

	it("is labelled as this session's exception, and is offered for a key the machine does not cap", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission()], questions: [] } };
		await browserPage.viewport(1200, 800);
		const screen = await mount(withPolicy({ webfetch: "ask" }));
		await expect
			.element(screen.getByRole("button", { name: "Always allow (this session)" }))
			.toBeVisible();
	});

	it("still offers it for a key the machine's own ceiling holds below allow (bash asks by default)", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission()], questions: [] } };
		await browserPage.viewport(1200, 800);
		const screen = await mount(withPolicy({ bash: "ask" }));
		await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
		await expect
			.element(screen.getByRole("button", { name: "Always allow (this session)" }))
			.toBeVisible();
	});

	it("offers it on every machine's ask, whatever its ceiling", async () => {
		fake.pendingByDevice = {
			d1: { permissions: [permission("a1", "perm-1")], questions: [] },
			d2: { permissions: [permission("a2", "perm-2")], questions: [] },
		};
		await browserPage.viewport(1200, 800);
		codeDeviceList.devices = [
			withPolicy({ bash: "ask" }),
			{ ...withPolicy({}), id: "d2", name: "Open box" },
		] as unknown as typeof codeDeviceList.devices;
		codeDeviceList.loading = false;
		sessionStorage.setItem(EXPANDED_KEY, "1");
		const screen = await renderWithApp(NeedsYouInbox);
		await expect.element(screen.getByTestId("needs-you-item").first()).toBeVisible();
		await vi.waitFor(() => expect(screen.getByTestId("needs-you-item").elements()).toHaveLength(2));
		// Both cards offer it: the ceiling no longer hides a human's "always".
		expect(
			screen.getByRole("button", { name: "Always allow (this session)" }).elements()
		).toHaveLength(2);
	});
});

describe("NeedsYouInbox a new subagent's first turn", () => {
	it("names it on a subagent's ask, read from that subagent's transcript", async () => {
		fake.pendingByDevice = {
			d1: {
				permissions: [permission("child-1", "perm-1", { rootId: "root-1" })],
				questions: [],
			},
		};
		fake.timelines = { "child-1": [{ type: "user", text: "look around" }] };
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect
			.element(screen.getByTestId("first-turn-chip"))
			.toMatchTextContent("New subagent · first turn asks");
	});

	it("does not name it once that subagent has had another turn", async () => {
		fake.pendingByDevice = {
			d1: {
				permissions: [permission("child-1", "perm-1", { rootId: "root-1" })],
				questions: [],
			},
		};
		fake.timelines = {
			"child-1": [
				{ type: "user", text: "look around" },
				{ type: "user", text: "now this" },
			],
		};
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(screen.getByTestId("first-turn-chip").elements()).toHaveLength(0);
	});

	it("does not name it on a top-level session's ask", async () => {
		fake.pendingByDevice = {
			d1: { permissions: [permission("root-1", "perm-1", { rootId: "root-1" })], questions: [] },
		};
		fake.timelines = { "root-1": [{ type: "user", text: "start" }] };
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(screen.getByTestId("first-turn-chip").elements()).toHaveLength(0);
	});

	it("does not name it when the root is not on Allow", async () => {
		fake.pendingByDevice = {
			d1: {
				permissions: [permission("child-1", "perm-1", { rootId: "root-1" })],
				questions: [],
			},
		};
		fake.timelines = { "child-1": [{ type: "user", text: "look around" }] };
		fake.rootModes = { "root-1": "ask" };
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(screen.getByTestId("first-turn-chip").elements()).toHaveLength(0);
	});

	it("does not name it when the root mode cannot be read", async () => {
		fake.pendingByDevice = {
			d1: {
				permissions: [permission("child-1", "perm-1", { rootId: "root-1" })],
				questions: [],
			},
		};
		fake.timelines = { "child-1": [{ type: "user", text: "look around" }] };
		fake.failAgent = true;
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(screen.getByTestId("first-turn-chip").elements()).toHaveLength(0);
	});
});

describe("NeedsYouInbox collapsed bar", () => {
	it("starts as a one-line bar with the count, cards hidden", async () => {
		fake.pendingByDevice = {
			d1: { permissions: [permission("a1", "perm-1")], questions: [question("a2", "que-1")] },
		};
		await browserPage.viewport(1200, 800);
		const screen = await mount(undefined, false);
		await expect.element(screen.getByTestId("needs-you-inbox")).toBeVisible();
		const toggle = screen.getByRole("button", { name: "2 waiting for you" });
		await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByTestId("needs-you-item").elements()).toHaveLength(0);
		expect(screen.getByRole("button", { name: "Allow once" }).elements()).toHaveLength(0);
	});

	it("says '1 waiting for you' for one", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission()], questions: [] } };
		await browserPage.viewport(1200, 800);
		const screen = await mount(undefined, false);
		await expect.element(screen.getByRole("button", { name: "1 waiting for you" })).toBeVisible();
	});

	it("expands on a click, remembers it for the browser session, and collapses again", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission()], questions: [] } };
		await browserPage.viewport(1200, 800);
		const first = await mount(undefined, false);
		await first.getByRole("button", { name: "1 waiting for you" }).click();
		await expect.element(first.getByTestId("needs-you-item")).toBeVisible();
		expect(sessionStorage.getItem(EXPANDED_KEY)).toBe("1");
		first.unmount();

		// A later mount in the same browser session opens as the person left it.
		const second = await mount(undefined, false);
		await expect.element(second.getByTestId("needs-you-item")).toBeVisible();
		await second.getByRole("button", { name: "1 waiting for you" }).click();
		expect(second.getByTestId("needs-you-item").elements()).toHaveLength(0);
		expect(sessionStorage.getItem(EXPANDED_KEY)).toBeNull();
		second.unmount();

		const third = await mount(undefined, false);
		await expect
			.element(third.getByRole("button", { name: "1 waiting for you" }))
			.toHaveAttribute("aria-expanded", "false");
	});

	it("still starts collapsed when the browser will not give it storage", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission()], questions: [] } };
		await browserPage.viewport(1200, 800);
		const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		try {
			const screen = await mount(undefined, false);
			await expect
				.element(screen.getByRole("button", { name: "1 waiting for you" }))
				.toHaveAttribute("aria-expanded", "false");
		} finally {
			spy.mockRestore();
		}
	});
});

describe("NeedsYouInbox and the session open in the agent view", () => {
	it("leaves out the open session's ask, which the agent view already shows", async () => {
		fake.pendingByDevice = {
			d1: { permissions: [permission("a1", "perm-1")], questions: [question("a2", "que-1")] },
		};
		livePage.url = new URL("http://localhost:3000/code?device=d1&ws=w1&agent=a1");
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByTestId("needs-you-item")).toBeVisible();
		expect(screen.getByTestId("needs-you-item").elements()).toHaveLength(1);
		expect(inbox()?.textContent).toContain("Second");
		expect(inbox()?.textContent).not.toContain("Build it");
		await expect
			.element(screen.getByRole("button", { name: "1 waiting in another session" }))
			.toBeVisible();
	});

	it("draws no bar when the only pending asks belong to the open session", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission("a1", "perm-1")], questions: [] } };
		livePage.url = new URL("http://localhost:3000/code?device=d1&ws=w1&agent=a1");
		await browserPage.viewport(1200, 800);
		await mount();
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(inbox()).toBeNull();
	});

	it("lists them again when the person opens another session", async () => {
		fake.pendingByDevice = { d1: { permissions: [permission("a1", "perm-1")], questions: [] } };
		livePage.url = new URL("http://localhost:3000/code?device=d1&ws=w1&agent=a1");
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(inbox()).toBeNull();

		livePage.url = new URL("http://localhost:3000/code?device=d1&ws=w1&agent=a9");
		flushSync();
		await expect.element(screen.getByTestId("needs-you-item")).toBeVisible();
		expect(inbox()?.textContent).toContain("Build it");
	});

	it("matches the device too: the same session id on another machine is still listed", async () => {
		fake.pendingByDevice = {
			d2: { permissions: [permission("a1", "perm-1")], questions: [] },
		};
		livePage.url = new URL("http://localhost:3000/code?device=d1&ws=w1&agent=a1");
		await browserPage.viewport(1200, 800);
		codeDeviceList.devices = [
			{ id: "d1", name: "Box", status: "paired", online: true },
			{ id: "d2", name: "Other", status: "paired", online: true },
		] as unknown as typeof codeDeviceList.devices;
		codeDeviceList.loading = false;
		sessionStorage.setItem(EXPANDED_KEY, "1");
		const screen = await renderWithApp(NeedsYouInbox);
		await expect.element(screen.getByTestId("needs-you-item")).toBeVisible();
	});

	it("keeps answering converged: answering the listed ask clears the bar", async () => {
		fake.pendingByDevice = {
			d1: { permissions: [permission("a1", "perm-1")], questions: [question("a2", "que-1")] },
		};
		livePage.url = new URL("http://localhost:3000/code?device=d1&ws=w1&agent=a1");
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await expect.element(screen.getByTestId("needs-you-item")).toBeVisible();
		await screen.getByRole("button", { name: "Skip" }).click();
		await vi.waitFor(() => expect(inbox()).toBeNull());
	});
});

describe("NeedsYouInbox, browse approvals (ADR 0116)", () => {
	const approval = {
		elicitationId: "11111111-1111-4111-8111-111111111111",
		conversationId: "c1",
		conversationTitle: "Shoes",
		expiresAt: Date.now() + 600_000,
		request: {
			elicitationId: "11111111-1111-4111-8111-111111111111",
			server: "browser_act",
			mode: "form",
			message: "Click",
			toolApproval: { tool: "browser_act", args: {} },
			browse: {
				sentence: 'Click "Pay €120" on shop.example.com',
				site: "shop.example.com",
				url: "https://shop.example.com/cart",
				reason: "verb",
			},
		},
	};
	const posts: Array<{ url: string; body: unknown }> = [];

	beforeEach(() => {
		posts.length = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.includes("/api/v2/browse/approvals")) {
					return new Response(JSON.stringify({ approvals: [approval] }), {
						headers: { "content-type": "application/json" },
					});
				}
				if (url.includes("/approvals/")) {
					posts.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
					return new Response(JSON.stringify({}), {
						headers: { "content-type": "application/json" },
					});
				}
				return new Response("{}", { status: 404 });
			})
		);
	});

	it("lists a browsing ask with no machine at all, with its chat, and answers it from the inbox", async () => {
		await browserPage.viewport(1200, 800);
		sessionStorage.setItem(EXPANDED_KEY, "1");
		codeDeviceList.devices = [];
		codeDeviceList.loading = false;
		const screen = await renderWithApp(NeedsYouInbox);
		await expect.element(screen.getByTestId("needs-you-browse-item")).toBeVisible();
		expect(inbox()?.textContent).toContain("Shoes");
		expect(inbox()?.textContent).toContain('Click "Pay €120" on shop.example.com');
		expect(inbox()?.textContent).toContain("https://shop.example.com/cart");
		expect(inbox()?.querySelector('a[href$="/conversation/c1"]')?.getAttribute("href")).toContain(
			"/conversation/c1"
		);

		await screen.getByRole("button", { name: "Allow this action" }).click();
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		expect(posts[0].url).toContain(`/api/v3/conversations/c1/approvals/${approval.elicitationId}`);
		expect(posts[0].body).toMatchObject({ action: "accept" });
	});

	it("works on a phone viewport and counts the ask", async () => {
		await browserPage.viewport(400, 800);
		sessionStorage.setItem(EXPANDED_KEY, "1");
		codeDeviceList.devices = [];
		codeDeviceList.loading = false;
		const screen = await renderWithApp(NeedsYouInbox);
		await expect.element(screen.getByTestId("needs-you-browse-item")).toBeVisible();
		expect(inbox()?.textContent).toContain("1");
		await screen.getByRole("button", { name: "Deny" }).click();
		await vi.waitFor(() => expect(posts[0]?.body).toMatchObject({ action: "decline" }));
	});
});

describe("NeedsYouInbox browse approvals and the event stream", () => {
	// No spreading of reads: the one after a snapshot can otherwise come up to a second later.
	beforeEach(() => {
		vi.spyOn(Math, "random").mockReturnValue(0);
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const snapshot = async (server: ReturnType<typeof fakeEventFeed>) => {
		await vi.waitFor(() => expect(server.open()).toBe(1));
		server.snapshot();
	};

	it("are read when an approval event says so, and about once a minute besides", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
		try {
			let reads = 0;
			const server = fakeEventFeed(() => {
				reads += 1;
				return Response.json({ approvals: [] });
			});
			await mount();
			await snapshot(server);
			// The first read, and the one after the snapshot.
			await vi.waitFor(() => expect(reads).toBe(2));
			server.send("approval", { id: "e1", conversationId: "c1", state: "open" });
			await vi.waitFor(() => expect(reads).toBe(3));
			vi.advanceTimersByTime(56_000);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(reads).toBe(3);
			vi.advanceTimersByTime(8000);
			await vi.waitFor(() => expect(reads).toBe(4));
		} finally {
			vi.useRealTimers();
		}
	});

	it("are read again at the next tick when the read for an event failed", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
		try {
			let reads = 0;
			let failing = false;
			const server = fakeEventFeed(() => {
				reads += 1;
				return failing ? new Response("", { status: 502 }) : Response.json({ approvals: [] });
			});
			await mount();
			await snapshot(server);
			await vi.waitFor(() => expect(reads).toBe(2));
			failing = true;
			server.send("approval", { id: "e1", conversationId: "c1", state: "open" });
			await vi.waitFor(() => expect(reads).toBe(3));
			await new Promise((resolve) => setTimeout(resolve, 50));
			vi.advanceTimersByTime(8000);
			await vi.waitFor(() => expect(reads).toBe(4));
		} finally {
			vi.useRealTimers();
		}
	});
});
