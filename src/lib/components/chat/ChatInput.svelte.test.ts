import ChatInput from "./ChatInput.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { tick } from "svelte";
import { page } from "vitest/browser";
import { get, writable } from "svelte/store";
import { error as errorToast } from "#lib/stores/errors.ts";
import { m } from "#lib/paraglide/messages.js";
import { connectors, connectorsFailed, connectorsLoaded } from "#lib/stores/mcpConnectors.ts";
import { allMcpServers } from "#lib/stores/mcpServers.ts";
import type { McpConnectorView } from "#lib/types/McpConnector.ts";
import { connectorListing, LIST_URL } from "#lib/components/__tests__/connectorListing.ts";

/** The connector list loads over a fetch; a slow CI runner needs more than
 * vi.waitFor's 1s default (a 5s bound still fails fast on a real regression). */
const waitSlow = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 5000 });

// The composer's MCP stores read `$env/dynamic/public` at module scope; the
// client project runs in a real browser where no SvelteKit env exists.
vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

/**
 * Resize the browser page and wait until the page itself reports it. `page.viewport` resolves
 * when Playwright has issued the resize, but the iframe's `innerWidth` and the composer's
 * `(max-width: 767px)` MediaQuery catch up a frame later. A test that renders in that gap (or
 * restores from a stale `innerWidth`) gets the wrong side for its submenus. Every file starts at
 * vitest's default 414x896 (a phone), so every test here sets one known desktop size, and each
 * resize waits for the media query to settle.
 */
const DESKTOP = { width: 1280, height: 800 };
const setViewport = async (width: number, height: number) => {
	await page.viewport(width, height);
	await vi.waitFor(
		() => {
			expect(window.innerWidth).toBe(width);
			expect(window.innerHeight).toBe(height);
			expect(window.matchMedia("(max-width: 767px)").matches).toBe(width <= 767);
		},
		{ timeout: 5000 }
	);
};

const find = (root: ParentNode, selector: string): HTMLElement => {
	const el = root.querySelector<HTMLElement>(selector);
	if (!el) throw new Error(`no element matching ${selector}`);
	return el;
};

/**
 * Open a bits-ui dropdown from a test. Its trigger opens on a *trusted*
 * pointerdown or on Enter — and vitest-browser-svelte's container lives in
 * the page, not in a shadow root, but a synthetic `pointerdown` carries
 * `isTrusted: false` and is ignored. Focusing the trigger and dispatching a
 * synthetic keydown Enter reaches the trigger's own handler, which has no
 * trust check. (Copied from ProjectsBranch's harness, for the same reason.)
 */
const fireTap = (el: HTMLElement) => {
	el.focus();
	el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
};

const stores = [
	{ id: "aaaaaaaaaaaaaaaaaaaaaaaa", name: "Specs", description: "" },
	{ id: "bbbbbbbbbbbbbbbbbbbbbbbb", name: "Minutes", description: "" },
];

const CONV_ID = "0123456789abcdef01234567";

// What the connectors endpoint answers. Opening the MCP submenu refreshes,
// so the stub has to keep answering the seeded list or the refresh would
// wipe what the test put in the store.
let stubbedConnectors: McpConnectorView[] = [];

function stubFetch(
	overrides: {
		patchStatus?: number;
		patchFields?: string[];
		connectorsStatus?: number;
		connectors?: McpConnectorView[];
	} = {}
) {
	const calls: Array<{ method: string; url: string; body: unknown }> = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string | URL, init?: RequestInit) => {
			const href = String(url);
			const method = init?.method ?? "GET";
			calls.push({ method, url: href, body: init?.body ? JSON.parse(String(init.body)) : null });
			if (href.endsWith("/api/v2/gateway/vector_stores") && method === "GET") {
				return new Response(JSON.stringify({ data: stores }), { status: 200 });
			}
			if (href.includes(LIST_URL) && method === "GET") {
				const status = overrides.connectorsStatus ?? 200;
				if (status !== 200) return new Response("oops", { status });
				return connectorListing(overrides.connectors ?? stubbedConnectors);
			}
			if (href.endsWith(`/api/v3/conversations/${CONV_ID}`) && method === "PATCH") {
				const status = overrides.patchStatus ?? 200;
				return Response.json(
					status === 200
						? {}
						: { code: "invalid_request", detail: "boom", fields: overrides.patchFields },
					{ status }
				);
			}
			throw new Error(`unexpected fetch: ${method} ${href}`);
		})
	);
	return calls;
}

const settingsContext = new Map<string, unknown>([["settings", writable({ activeModel: "m" })]]);

async function renderComposer(
	params: Record<string, string>,
	attached: { id: string; name: string }[] = [],
	autoApproveTools = false,
	pageData: Record<string, unknown> = {},
	extraProps: Record<string, unknown> = {}
) {
	let host = document.getElementById("app");
	if (!host) {
		host = document.createElement("div");
		host.id = "app";
		document.body.appendChild(host);
	}
	const mounted = await renderWithApp(
		ChatInput,
		{
			knowledgeBases: attached,
			mimeTypes: ["text/plain", "image/png"],
			autoApproveTools,
			...extraProps,
		},
		{
			page: {
				params,
				data: { user: { username: "tester" }, loginEnabled: true, ...pageData },
			},
			baseElement: host,
			context: settingsContext,
		}
	);
	return { ...mounted, container: host };
}

beforeEach(async () => {
	await setViewport(DESKTOP.width, DESKTOP.height);
	document.getElementById("app")?.remove();
	// Connector and base-server stores persist across tests in this file;
	// reset them so each submenu test starts from what it seeds.
	stubbedConnectors = [];
	connectors.set([]);
	connectorsLoaded.set(false);
	connectorsFailed.set(false);
	allMcpServers.set([]);
	for (let i = localStorage.length - 1; i >= 0; i--) {
		const key = localStorage.key(i);
		if (key?.includes(":mcp:")) localStorage.removeItem(key);
	}
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	document.getElementById("app")?.remove();
});

/** The submenu trigger labelled `label`. Ancestor containers' text can start
 * with the same label, and clicking one of those is a no-op, so take the
 * shortest match: the trigger itself. */
const submenuTrigger = (label: string): HTMLElement | undefined =>
	[...document.body.querySelectorAll<HTMLElement>("div")]
		.filter((el) => el.textContent?.trim().startsWith(label))
		.sort((a, b) => (a.textContent?.trim().length ?? 0) - (b.textContent?.trim().length ?? 0))[0];

/** Open the "+" menu and wait until it is interactive. bits-ui's focus scope
 * moves focus into the root menu in a requestAnimationFrame after it mounts.
 * A submenu opened before that frame loses: the late focus lands in the root
 * menu, outside the submenu, and the submenu closes itself. The menu's text
 * is there before the frame, so wait for focus to settle inside it. */
const openMenu = async (container: HTMLElement) => {
	fireTap(find(container, 'button[aria-label="Add attachment"]'));
	await waitSlow(() => {
		const menu = document.body.querySelector('[role="menu"]');
		expect(menu?.textContent).toContain("Knowledge bases");
		expect(menu?.contains(document.activeElement)).toBe(true);
	});
};

/** What is in the DOM, for a failure message: a submenu that never shows is either closed again,
 * never opened, or was never reached, and a bare "undefined" cannot tell those apart. */
const menuDiagnostics = () => {
	const q = (sel: string) => document.body.querySelectorAll(sel).length;
	const trigger = submenuTrigger("Knowledge bases");
	const root = document.body.querySelector("[data-dropdown-menu-content]");
	const active = document.activeElement;
	return JSON.stringify({
		rootMenus: q("[data-dropdown-menu-content]"),
		subMenus: q("[data-dropdown-menu-sub-content]"),
		menuRoles: q('[role="menu"]'),
		triggerState: trigger?.getAttribute("data-state") ?? null,
		triggerFound: !!trigger,
		rootState: root?.getAttribute("data-state") ?? null,
		activeElement: active ? `${active.tagName}${active.id ? "#" + active.id : ""}` : null,
		activeInMenu: !!root?.contains(active),
		hasFocus: document.hasFocus(),
		inner: `${window.innerWidth}x${window.innerHeight}`,
	});
};

const openKnowledgeSubmenu = async (_container: HTMLElement) => {
	const trigger = submenuTrigger("Knowledge bases");
	if (!trigger) throw new Error(`no knowledge submenu trigger: ${menuDiagnostics()}`);
	trigger.click();
	// The submenu itself, then the list its opening fetches.
	try {
		await waitSlow(() =>
			expect(
				document.body.querySelector("[data-dropdown-menu-sub-content]")?.textContent ?? ""
			).toContain("Specs")
		);
	} catch (error) {
		throw new Error(
			`the knowledge submenu never showed Specs: ${menuDiagnostics()}\n${String(error)}`
		);
	}
};

describe("ChatInput: attaching knowledge bases", () => {
	it("lists the caller's bases in the submenu and toggles one on with a PATCH", async () => {
		const calls = stubFetch();
		const { container } = await renderComposer({ id: CONV_ID });
		await openMenu(container);
		await openKnowledgeSubmenu(container);

		const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(
			(el) => el.textContent?.includes("Specs")
		);
		if (!item) throw new Error("no Specs checkbox item");
		expect(item.getAttribute("aria-checked")).toBe("false");
		item.click();

		await waitSlow(() =>
			expect(calls).toContainEqual({
				method: "PATCH",
				url: expect.stringContaining(`/api/v3/conversations/${CONV_ID}`),
				body: { knowledgeBaseIds: ["aaaaaaaaaaaaaaaaaaaaaaaa"] },
			})
		);
		expect(item.getAttribute("aria-checked")).toBe("true");
	});

	it("toggling off sends the shortened list", async () => {
		const calls = stubFetch();
		const { container } = await renderComposer({ id: CONV_ID }, [
			{ id: "aaaaaaaaaaaaaaaaaaaaaaaa", name: "Specs" },
		]);
		await openMenu(container);
		await openKnowledgeSubmenu(container);

		const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(
			(el) => el.textContent?.includes("Specs")
		);
		if (!item) throw new Error("no Specs checkbox item");
		expect(item.getAttribute("aria-checked")).toBe("true");
		item.click();

		await waitSlow(() =>
			expect(calls).toContainEqual({
				method: "PATCH",
				url: expect.stringContaining(`/api/v3/conversations/${CONV_ID}`),
				body: { knowledgeBaseIds: [] },
			})
		);
		expect(item.getAttribute("aria-checked")).toBe("false");
	});

	it("a refused attach rolls the toggle back", async () => {
		stubFetch({ patchStatus: 400 });
		const { container } = await renderComposer({ id: CONV_ID });
		await openMenu(container);
		await openKnowledgeSubmenu(container);

		const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(
			(el) => el.textContent?.includes("Specs")
		);
		if (!item) throw new Error("no Specs checkbox item");
		item.click();

		await waitSlow(() => expect(item.getAttribute("aria-checked")).toBe("false"));
	});

	it.each<[string, string[] | undefined, () => string]>([
		["the server's sentence", undefined, () => "boom"],
		[
			"its own past the contract's limit",
			["body.knowledgeBaseIds"],
			() => m["chat.input.knowledge_failed"](),
		],
	])("shows %s for a refused attach", async (_name, patchFields, sentence) => {
		stubFetch({ patchStatus: 400, patchFields });
		errorToast.set(undefined);
		const { container } = await renderComposer({ id: CONV_ID });
		await openMenu(container);
		await openKnowledgeSubmenu(container);
		[...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')]
			.find((el) => el.textContent?.includes("Specs"))
			?.click();

		await waitSlow(() => expect(get(errorToast)).toBe(sentence()));
	});

	it("before a conversation exists, toggling stays local and PATCHes nothing", async () => {
		const calls = stubFetch();
		const { container } = await renderComposer({});
		await openMenu(container);
		await openKnowledgeSubmenu(container);

		const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(
			(el) => el.textContent?.includes("Specs")
		);
		if (!item) throw new Error("no Specs checkbox item");
		item.click();

		await waitSlow(() => expect(item.getAttribute("aria-checked")).toBe("true"));
		expect(calls.filter((call) => call.method === "PATCH")).toEqual([]);
	});

	it("the menu has no Add audio item when audio is not accepted", async () => {
		stubFetch();
		const { container } = await renderComposer({ id: CONV_ID });
		await openMenu(container);
		expect(document.body.textContent).toContain("Add file");
		expect(document.body.textContent).not.toContain("Add audio");
		expect(container.querySelector('input[aria-label="Upload audio"]')).toBeNull();
	});

	it("a composer whose mimeTypes take no audio (the agent's) never shows Add audio", async () => {
		stubFetch();
		const { container } = await renderComposer({ id: CONV_ID }, [], false, {
			audioAttachments: true,
		});
		await openMenu(container);
		expect(document.body.textContent).not.toContain("Add audio");
		expect(container.querySelector('input[aria-label="Upload audio"]')).toBeNull();
	});

	it("Add audio is a top-level item whose input accepts audio only", async () => {
		stubFetch();
		const { container } = await renderComposer(
			{ id: CONV_ID },
			[],
			false,
			{ audioAttachments: true },
			{ mimeTypes: ["text/plain", "audio/mpeg", "audio/wav"] }
		);
		await openMenu(container);
		expect(document.body.textContent).toContain("Add audio");
		expect(document.body.textContent).toContain("Transcribed for the chat");
		const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
			el.textContent?.includes("Add audio")
		);
		expect(item).toBeTruthy();
		const input = container.querySelector('input[aria-label="Upload audio"]') as HTMLInputElement;
		expect(input).toBeTruthy();
		const accept = input.getAttribute("accept")?.split(",") ?? [];
		expect(accept.length).toBeGreaterThan(0);
		// Audio types, and audio extensions for the files a phone gives no type.
		expect(accept.every((t) => t.startsWith("audio/") || /^\.[a-z0-9]+$/.test(t))).toBe(true);
		expect(accept).toContain(".opus");
		expect(accept).toContain(".m4a");
	});

	it("the menu has no Create an image item unless an image model resolves for the user", async () => {
		stubFetch();
		const { container } = await renderComposer({ id: CONV_ID });
		await openMenu(container);
		expect(document.body.textContent).toContain("Add file");
		expect(document.body.textContent).not.toContain("Create an image");
	});

	it("Create an image puts a starter in the draft and focuses it", async () => {
		stubFetch();
		const { container } = await renderComposer({ id: CONV_ID }, [], false, {
			imageGeneration: true,
		});
		await openMenu(container);
		const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
			el.textContent?.includes("Create an image")
		);
		if (!item) throw new Error("no Create an image item");
		item.click();
		const box = container.querySelector("textarea") as HTMLTextAreaElement;
		await waitSlow(() => expect(box.value).toBe("Create an image of "));
		await waitSlow(() => expect(document.activeElement).toBe(box));
		expect(box.selectionStart).toBe(box.value.length);
	});

	it("an anonymous composer never reaches the knowledge submenu", async () => {
		stubFetch();
		let host = document.getElementById("app");
		if (!host) {
			host = document.createElement("div");
			host.id = "app";
			document.body.appendChild(host);
		}
		await renderWithApp(
			ChatInput,
			{ mimeTypes: ["text/plain", "image/png"] },
			{
				page: { params: {}, data: { loginEnabled: true } },
				baseElement: host,
				context: settingsContext,
			}
		);
		// requireAuthUser() closes the dropdown outright for an anonymous
		// session — the menu itself never opens, so no submenu inside it either.
		fireTap(find(host, 'button[aria-label="Add attachment"]'));
		await waitSlow(() => expect(document.body.textContent).not.toContain("Add file"));
		expect(document.body.textContent).not.toContain("Knowledge bases");
	});
});

describe("ChatInput: no connectors in the composer (ADR 0104)", () => {
	const notion: McpConnectorView = {
		id: "conn-notion",
		key: "connector:conn-notion",
		enabled: true,
		name: "Notion",
		url: "https://mcp.notion.com/mcp",
		auth: "oauth",
		scope: "user",
		manageable: true,
		connected: true,
		canAuthorize: true,
		updatedAt: new Date().toISOString(),
	};

	it("lists no connectors in the + menu and shows no count pill, however many are on", async () => {
		stubbedConnectors = [notion];
		connectors.set([notion]);
		connectorsLoaded.set(true);
		allMcpServers.set([
			{
				id: "base-search",
				key: "base:search",
				name: "search",
				url: "https://search.example.com/mcp",
				type: "base",
				mode: "locked",
				enabled: true,
			},
		]);
		stubFetch();
		const { container } = await renderComposer({ id: CONV_ID });
		await openMenu(container);
		// The knowledge submenu is still there; the connectors one is gone, and so are the rows
		// and the pill the old picker drew. Switching connectors is Resources's job.
		expect(submenuTrigger("Knowledge bases")).toBeTruthy();
		expect(submenuTrigger("Connectors")).toBeUndefined();
		expect(document.body.textContent).not.toContain("Notion");
		expect(document.body.textContent).not.toContain("Manage connectors");
		expect(container.querySelector('[data-testid="connectors-pill"]')).toBeNull();
	});
});

describe("ChatInput: composer toolbar order and attach-menu cascade", () => {
	const openSubmenu = async (name: string, waitFor: string) => {
		// Ancestor containers also start with the label (their textContent
		// includes it), so pick the shortest match: the trigger itself, whose
		// trimmed text is exactly the label. Clicking an ancestor is a no-op.
		const candidates = [...document.body.querySelectorAll("div")]
			.filter((el) => el.textContent?.trim().startsWith(name))
			.sort((a, b) => (a.textContent?.trim().length ?? 0) - (b.textContent?.trim().length ?? 0));
		const trigger = candidates[0];
		if (!trigger) throw new Error(`no ${name} submenu trigger`);
		trigger.click();
		await waitSlow(() => expect(document.body.textContent).toContain(waitFor));
		await settlePanels();
	};

	const panelRects = (): string[] =>
		[...document.body.querySelectorAll<HTMLElement>('[role="menu"]')].map((menu) => {
			const r = menu.getBoundingClientRect();
			return [r.left, r.right, r.top, r.bottom].join(",");
		});

	// floating-ui positions async; wait until every open panel stops moving so
	// the assertions below measure the settled cascade, not a transient.
	async function settlePanels() {
		for (let i = 0; i < 20; i++) {
			const before = panelRects().join("|");
			await new Promise((resolve) => setTimeout(resolve, 40));
			const after = panelRects().join("|");
			if (before.length > 0 && before === after) return;
		}
		throw new Error("attach-menu panels never settled");
	}

	function expectPanelsInViewport() {
		const panels = [...document.body.querySelectorAll<HTMLElement>('[role="menu"]')];
		expect(panels.length).toBeGreaterThan(0);
		for (const panel of panels) {
			const r = panel.getBoundingClientRect();
			expect(r.left, "panel past the left viewport edge").toBeGreaterThanOrEqual(0);
			expect(r.right, "panel past the right viewport edge").toBeLessThanOrEqual(window.innerWidth);
			expect(r.top, "panel past the top viewport edge").toBeGreaterThanOrEqual(0);
			expect(r.bottom, "panel past the bottom viewport edge").toBeLessThanOrEqual(
				window.innerHeight
			);
		}
	}

	it("puts the attach trigger before the permission shield", async () => {
		stubFetch();
		const { container } = await renderComposer({ id: CONV_ID });
		const attach = find(container, 'button[aria-label="Add attachment"]');
		const shield = find(container, '[data-testid="permission-shield"]');
		expect(attach.compareDocumentPosition(shield) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("shows no web search or asks-first chip in the composer row", async () => {
		stubFetch();
		const { container } = await renderComposer({ id: CONV_ID });
		const labels = [...container.querySelectorAll("button")].map((b) => b.textContent?.trim());
		expect(labels.join("|")).not.toContain("Web search");
		expect(labels.join("|")).not.toContain("Asks first");
	});

	it("at phone width, the root menu and every submenu stay inside the viewport", async () => {
		await setViewport(390, 844);
		try {
			stubFetch();
			const { container } = await renderComposer({ id: CONV_ID });
			await openMenu(container);
			await settlePanels();
			expectPanelsInViewport();

			await openSubmenu("Knowledge bases", "Specs");
			expectPanelsInViewport();

			await openSubmenu("Add file", "Upload from this device");
			expectPanelsInViewport();
		} finally {
			await setViewport(DESKTOP.width, DESKTOP.height);
		}
	});

	describe("ChatInput: the permission shield", () => {
		const shieldOf = (container: HTMLElement) =>
			find(container, '[data-testid="permission-shield"]');
		const openShield = async (container: HTMLElement) => {
			fireTap(shieldOf(container));
			await waitSlow(() =>
				expect(document.body.querySelector('[data-testid="permission-shield-ask"]')).not.toBeNull()
			);
		};

		it("is icon-only on the default (Ask): no label, no tint", async () => {
			stubFetch();
			const { container } = await renderComposer({ id: CONV_ID });
			const shield = shieldOf(container);
			expect(shield.getAttribute("data-mode")).toBe("ask");
			expect(shield.textContent?.trim()).toBe("");
			expect(shield.getAttribute("aria-label")).toBe("Permissions: Ask");
			expect(container.querySelector('[data-testid="permission-shield-label"]')).toBeNull();
			expect(shield.className).not.toContain("bg-accent-subtle");
		});

		it("wears a label and a tint when the chat is not on the default", async () => {
			stubFetch();
			const { container } = await renderComposer({ id: CONV_ID }, [], true);
			const shield = shieldOf(container);
			expect(shield.getAttribute("data-mode")).toBe("allow");
			expect(shield.textContent?.trim()).toBe("Allow");
			expect(shield.getAttribute("aria-label")).toBe("Permissions: Allow");
			expect(shield.className).toContain("bg-accent-subtle");
		});

		it("opens a menu with Ask, Allow and a link to the per-tool settings", async () => {
			stubFetch();
			const { container } = await renderComposer({ id: CONV_ID });
			await openShield(container);
			const items = [...document.body.querySelectorAll('[role="menuitemradio"]')].map((el) =>
				el.textContent?.trim()
			);
			expect(items).toHaveLength(2);
			expect(items[0]).toContain("Ask");
			expect(items[1]).toContain("Allow");
			expect(document.body.textContent).toContain("Default for new chats…");
		});

		it("choosing Allow in a chat PATCHes the override, never the settings", async () => {
			const calls = stubFetch();
			const { container } = await renderComposer({ id: CONV_ID });
			await openShield(container);
			find(document.body, '[data-testid="permission-shield-allow"]').click();

			await waitSlow(() =>
				expect(calls).toContainEqual({
					method: "PATCH",
					url: expect.stringContaining(`/api/v3/conversations/${CONV_ID}`),
					body: { toolApproval: "always-allow" },
				})
			);
			await waitSlow(() => expect(shieldOf(container).getAttribute("data-mode")).toBe("allow"));
			expect(calls.some((call) => call.url.includes("/settings"))).toBe(false);
		});

		it("a refused change rolls back to what the server holds", async () => {
			stubFetch({ patchStatus: 400 });
			const { container } = await renderComposer({ id: CONV_ID });
			await openShield(container);
			find(document.body, '[data-testid="permission-shield-allow"]').click();
			await waitSlow(() => expect(shieldOf(container).getAttribute("data-mode")).toBe("ask"));
		});

		it("before a conversation exists, choosing stays local and PATCHes nothing", async () => {
			const calls = stubFetch();
			const { container } = await renderComposer({});
			await openShield(container);
			find(document.body, '[data-testid="permission-shield-allow"]').click();
			await waitSlow(() => expect(shieldOf(container).getAttribute("data-mode")).toBe("allow"));
			expect(calls.filter((call) => call.method === "PATCH")).toEqual([]);
		});

		it("is absent from a composer that has no chat tools (the agent's)", async () => {
			stubFetch();
			const { container } = await renderComposer(
				{ id: CONV_ID },
				[],
				false,
				{},
				{ chatTools: false }
			);
			expect(container.querySelector('[data-testid="permission-shield"]')).toBeNull();
		});
	});

	it("on desktop the submenus still cascade to the right of the root menu", async () => {
		await setViewport(1280, 800);
		try {
			stubFetch();
			const { container } = await renderComposer({ id: CONV_ID });
			await openMenu(container);
			await openSubmenu("Knowledge bases", "Specs");

			// floating-ui can place the panel before the page's resize has reached it and
			// flip it to the bottom; it re-places once it has, so wait for the cascade.
			await waitSlow(() => {
				const panels = [...document.body.querySelectorAll<HTMLElement>('[role="menu"]')];
				expect(panels[panels.length - 1]?.getAttribute("data-side")).toBe("right");
			});
			await settlePanels();
			const panels = [...document.body.querySelectorAll<HTMLElement>('[role="menu"]')];
			const submenu = panels[panels.length - 1];
			if (!submenu) throw new Error("no submenu panel");
			expect(submenu.getAttribute("data-align")).toBe("center");
			expectPanelsInViewport();
		} finally {
			await setViewport(DESKTOP.width, DESKTOP.height);
		}
	});
});

/**
 * The `/` menu's wiring, for a composer that offers commands (the agent
 * composer's case; chat itself passes none and never sees this). The state
 * machine's own rules are unit-tested in `slashCommand.svelte.test.ts`; what
 * is pinned here is the component around it: the panel opens on a leading
 * slash, Tab accepts into the draft, and Enter hands a known command to
 * `onslashcommand` instead of `onsubmit` — while an unknown one still sends.
 */
describe("ChatInput: the / menu", () => {
	const COMMANDS = [
		{ name: "compact", description: "Shorten now", group: "panel" as const },
		{ name: "model", description: "Switch the model", hint: "[model]", group: "panel" as const },
	];

	async function renderSlashComposer(props: {
		onslashcommand: (command: { name: string }, args: string) => void;
		onsubmit: () => void;
	}) {
		let host = document.getElementById("app");
		if (!host) {
			host = document.createElement("div");
			host.id = "app";
			document.body.appendChild(host);
		}
		const mounted = await renderWithApp(
			ChatInput,
			{
				slashCommands: COMMANDS,
				...props,
			},
			{
				page: {
					params: {},
					data: { user: { username: "tester" }, loginEnabled: true },
				},
				baseElement: host,
				context: settingsContext,
			}
		);
		return { ...mounted, container: host };
	}

	async function typeDraft(container: HTMLElement, text: string) {
		const box = find(container, "textarea") as HTMLTextAreaElement;
		box.value = text;
		box.dispatchEvent(new Event("input", { bubbles: true }));
		await waitSlow(() =>
			expect(Boolean(document.getElementById("slash-command-listbox"))).toBe(
				text.startsWith("/") && !text.startsWith("//")
			)
		);
		return box;
	}

	it("a leading slash opens the menu; an unknown name still sends as text", async () => {
		const onslashcommand = vi.fn();
		const onsubmit = vi.fn();
		const { container } = await renderSlashComposer({ onslashcommand, onsubmit });

		const box = await typeDraft(container, "/nonsense");
		expect(document.getElementById("slash-command-listbox")).not.toBeNull();

		box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await waitSlow(() => expect(onsubmit).toHaveBeenCalledTimes(1));
		expect(onslashcommand).not.toHaveBeenCalled();
	});

	it("Enter runs a known command instead of sending, and carries its arguments", async () => {
		const onslashcommand = vi.fn();
		const onsubmit = vi.fn();
		const { container } = await renderSlashComposer({ onslashcommand, onsubmit });

		const box = await typeDraft(container, "/compact");
		box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await waitSlow(() =>
			expect(onslashcommand).toHaveBeenCalledWith(
				{ name: "compact", description: "Shorten now", group: "panel" },
				""
			)
		);
		expect(onsubmit).not.toHaveBeenCalled();
	});

	it("Tab accepts the highlighted-or-first result into the draft", async () => {
		const onslashcommand = vi.fn();
		const onsubmit = vi.fn();
		const { container } = await renderSlashComposer({ onslashcommand, onsubmit });

		const box = await typeDraft(container, "/mod");
		box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
		await waitSlow(() => expect(box.value).toBe("/model "));
		// The menu is closed by the accept, and the ghost hint is announced.
		expect(document.getElementById("slash-command-listbox")).toBeNull();
		expect(onslashcommand).not.toHaveBeenCalled();
		expect(onsubmit).not.toHaveBeenCalled();
	});
});

describe("ChatInput: taking a photo", () => {
	const renderMultimodal = async (coarse: boolean) => {
		vi.stubGlobal(
			"matchMedia",
			vi.fn((query: string) => ({
				matches: coarse && query === "(pointer: coarse)",
				media: query,
				addEventListener: () => {},
				removeEventListener: () => {},
			}))
		);
		stubFetch();
		let host = document.getElementById("app");
		if (!host) {
			host = document.createElement("div");
			host.id = "app";
			document.body.appendChild(host);
		}
		const mounted = await renderWithApp(
			ChatInput,
			{ mimeTypes: ["text/plain", "image/png"], modelIsMultimodal: true },
			{
				page: {
					params: {},
					data: { user: { username: "tester" }, loginEnabled: true },
				},
				baseElement: host,
				context: settingsContext,
			}
		);
		await tick();
		return mounted;
	};

	it("offers the camera on a touch device, through an input that opens it directly", async () => {
		const { container } = await renderMultimodal(true);
		fireTap(find(container, 'button[aria-label="Add attachment"]'));
		await waitSlow(() => expect(document.body.textContent).toContain("Take photo"));
		const camera = container.querySelector<HTMLInputElement>('input[aria-label="Take photo"]');
		expect(camera?.getAttribute("capture")).toBe("environment");
		expect(camera?.getAttribute("accept")).toBe("image/*");
	});

	it("leaves it out with a mouse, where browsers ignore the camera hint", async () => {
		const { container } = await renderMultimodal(false);
		fireTap(find(container, 'button[aria-label="Add attachment"]'));
		await waitSlow(() => expect(document.body.textContent).toContain("Add image(s)"));
		expect(document.body.textContent).not.toContain("Take photo");
	});
});

/**
 * The composer grows with its draft, but never past the visible height: the
 * cap is a fraction of `--app-dvh` (the shell's own measure, which follows
 * the keyboard — see `appViewport.ts`), not a fixed line count.
 */
describe("ChatInput: the composer's height", () => {
	it("a 40-line draft on a 400x700 phone caps at 40% of the height, past 4 lines", async () => {
		stubFetch();
		await setViewport(400, 700);
		document.documentElement.style.setProperty("--app-dvh", "700px");
		try {
			const { container } = await renderComposer({ id: CONV_ID });
			const box = find(container, "textarea") as HTMLTextAreaElement;
			const draft = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
			box.value = draft;
			box.dispatchEvent(new Event("input", { bubbles: true }));
			await tick();

			// The 40% cap (280px of the 700px --app-dvh), not 12 lines' worth of
			// text pushing past it.
			expect(box.getBoundingClientRect().height).toBeLessThanOrEqual(280);
			const style = getComputedStyle(box);
			const lineHeight = parseFloat(style.lineHeight);
			const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
			expect((box.clientHeight - padding) / lineHeight).toBeGreaterThan(4);
			// Beyond the cap the textarea scrolls inside instead of growing.
			expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
		} finally {
			document.documentElement.style.removeProperty("--app-dvh");
			await setViewport(DESKTOP.width, DESKTOP.height);
		}
	});
});
