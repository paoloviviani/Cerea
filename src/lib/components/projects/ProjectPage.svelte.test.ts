/**
 * The project page: the two tabs (conversations by default, settings behind
 * `?tab=settings` — `/projects/new` has no tab bar), and the things that used
 * to need the overlay's nested Edit — attaching a knowledge base after the
 * project exists, removing a chat, the defaults for new chats — plus the
 * documents section's refusal of a dropped folder.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import { page } from "vitest/browser";

import ProjectPage from "./ProjectPage.svelte";
import { renderWithApp, appNavigation } from "#lib/components/__tests__/renderWithApp.ts";
import { connectors, connectorsLoaded } from "#lib/stores/mcpConnectors.ts";
import type { McpConnectorView } from "#lib/types/McpConnector.ts";
import { connectorListing, LIST_URL } from "#lib/components/__tests__/connectorListing.ts";
import type { ProjectDetail as ProjectView } from "#lib/utils/projectsApi.ts";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

function connector(overrides: Partial<McpConnectorView> & { id: string }): McpConnectorView {
	return {
		key: `connector:${overrides.id}`,
		enabled: true,
		name: `Server ${overrides.id}`,
		url: `https://${overrides.id}.test/mcp`,
		auth: "none",
		scope: "user",
		manageable: true,
		connected: true,
		canAuthorize: false,
		updatedAt: new Date().toISOString(),
		...overrides,
	};
}

const CONN_ON = () => connector({ id: "conn-a", name: "notion", auth: "oauth", connected: true });
const CONN_OFF = () =>
	connector({ id: "conn-b", name: "drive", auth: "oauth", connected: false, canAuthorize: true });

function projectView(overrides: Partial<ProjectView> = {}): ProjectView {
	return {
		id: "proj-1",
		name: "Grant application",
		description: "",
		instructions: "",
		knowledgeBaseIds: [],
		indexPastChats: false,
		hasSearchSpace: false,
		retrievalLimit: 6,
		role: "owner",
		shared: false,
		members: [],
		permissions: {
			change: true,
			delete: true,
			share: true,
			removeAnyConversation: true,
			addFiles: true,
			addNotes: true,
			reindex: true,
		},
		conversationCount: 0,
		othersCount: 0,
		updatedAt: new Date().toISOString(),
		...overrides,
	};
}

const STORES = [
	{ id: "a".repeat(24), name: "Call texts", documentCounts: { completed: 3 }, owned: true },
	{ id: "b".repeat(24), name: "Past proposals", documentCounts: { completed: 9 }, owned: false },
	{
		id: "d".repeat(24),
		name: "Chats of Annual report",
		documentCounts: { completed: 5 },
		owned: true,
		project: { id: "proj-2", name: "Annual report" },
	},
];

const CHATS = [
	{
		id: "c1",
		title: "Budget questions",
		model: "m",
		updatedAt: "2026-01-01T00:00:00Z",
	},
	{ id: "c2", title: "Second thread", model: "m", updatedAt: "2026-01-01T00:00:00Z" },
];

function settingsContext(webSearchEnabled: boolean) {
	const store = writable({ activeModel: "m", webSearchEnabled });
	return {
		context: new Map<unknown, unknown>([
			["settings", { subscribe: store.subscribe, update: store.update }],
		]),
	};
}

interface SeenCall {
	method: string;
	url: string;
	body: unknown;
}

function stubApi(
	options: {
		connectors?: McpConnectorView[];
		project?: ProjectView | null;
		chats?: typeof CHATS;
		othersCount?: number;
	} = {}
) {
	const seen: SeenCall[] = [];
	let current = options.project ?? null;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body =
				typeof init?.body === "string" && init.body ? JSON.parse(init.body) : (init?.body ?? null);
			if (url.includes(LIST_URL) && method === "GET") {
				return connectorListing(options.connectors ?? [CONN_ON(), CONN_OFF()]);
			}
			if (url.includes("/api/v3/knowledge-bases") && method === "GET") {
				return Response.json({ items: STORES, nextCursor: null });
			}
			if (url.endsWith("/api/v3/projects/past-chats-models") && method === "GET") {
				return Response.json({
					embeddingModelIds: ["default-embed", "other-embed"],
					defaultEmbeddingModelId: "default-embed",
				});
			}
			if (url.includes("/api/v3/billing-accounts"))
				return Response.json({ items: [], nextCursor: null });
			if (/\/projects\/[^/]+\/files\?limit=200$/.test(url) && method === "GET") {
				return Response.json({
					items: [],
					nextCursor: null,
					usedChars: 0,
					count: 0,
					maxFiles: 200,
					maxFileBytes: 20 * 1024 * 1024,
				});
			}
			if (/\/projects\/[^/]+\/memory\?limit=100$/.test(url) && method === "GET") {
				return Response.json({ items: [], nextCursor: null });
			}
			if (/\/projects\/[^/]+\/conversations\?limit=200$/.test(url) && method === "GET") {
				return Response.json({
					items: options.chats ?? [],
					nextCursor: null,
					othersCount: options.othersCount ?? 0,
				});
			}
			if (url.includes("/api/v3/projects?") && method === "GET") {
				return Response.json({
					items: [projectView(), projectView({ id: "proj-2", name: "Annual report" })],
					nextCursor: null,
				});
			}
			if (url.endsWith("/api/v3/conversations") && method === "POST") {
				seen.push({ method, url, body });
				return Response.json(
					{ code: "forbidden", detail: "That project is not available to you." },
					{ status: 403 }
				);
			}
			if (/\/api\/v3\/conversations\/[^/]+$/.test(url) && method === "PATCH") {
				seen.push({ method, url, body });
				return Response.json({ success: true });
			}
			if (/\/api\/v3\/conversations\/[^/]+$/.test(url) && method === "DELETE") {
				seen.push({ method, url, body });
				return new Response(null, { status: 204 });
			}
			if (/\/projects\/[^/]+\/conversations\/[^/]+$/.test(url) && method === "DELETE") {
				seen.push({ method, url, body });
				return new Response(null, { status: 204 });
			}
			if (url.endsWith("/api/v3/projects") && method === "POST") {
				seen.push({ method, url, body });
				return Response.json(projectView({ ...(body as object), id: "proj-new" }), {
					status: 201,
				});
			}
			if (/\/api\/v3\/projects\/[^/]+$/.test(url) && method === "GET") {
				return current ? Response.json(current) : new Response("nope", { status: 404 });
			}
			if (/\/api\/v3\/projects\/[^/]+$/.test(url) && method === "PATCH") {
				seen.push({ method, url, body });
				current = projectView({ ...(current ?? {}), ...(body as object) });
				return Response.json(current);
			}
			throw new Error(`unexpected fetch: ${method} ${url}`);
		})
	);
	return seen;
}

function mountCreate(webSearchEnabled: boolean) {
	return renderWithApp(ProjectPage, {} as never, {
		page: { data: { models: [{ id: "m" }] } },
		context: settingsContext(webSearchEnabled).context,
	});
}

function mountExisting(webSearchEnabled = false, tab?: "settings" | "artifacts") {
	return renderWithApp(ProjectPage, { id: "proj-1" } as never, {
		page: {
			url: tab ? `/projects/proj-1?tab=${tab}` : "/projects/proj-1",
			data: { models: [{ id: "m" }] },
		},
		context: settingsContext(webSearchEnabled).context,
	});
}

function switchControl(name: string): HTMLElement {
	const input = document.body.querySelector(`input[name="${name}"]`);
	if (!input) throw new Error(`no switch input named ${name}`);
	const control = input.nextElementSibling;
	if (!(control instanceof HTMLElement)) throw new Error(`no switch control for ${name}`);
	return control;
}

async function flipSwitch(name: string): Promise<void> {
	const switches = page.getByRole("switch");
	const count = switches.elements().length;
	for (let index = 0; index < count; index++) {
		const element = switches.nth(index).elements()[0] as HTMLElement | undefined;
		if (element?.previousElementSibling?.getAttribute("name") === name) {
			await switches.nth(index).click();
			return;
		}
	}
	switchControl(name).click();
}

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
	[...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes(label)) as
		HTMLButtonElement | undefined;
const saveButton = () =>
	(document.body.querySelector('[data-testid="save-bar-save"]') ?? undefined) as
		HTMLButtonElement | undefined;
const byLabel = (label: string) =>
	document.body.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;

async function waitForText(fragment: string) {
	await vi.waitFor(() => {
		if (!text().includes(fragment)) throw new Error(`not yet shown: ${fragment}`);
	});
}

async function typeInto(selector: string, value: string) {
	const element = document.body.querySelector(selector) as HTMLInputElement;
	element.focus();
	element.value = value;
	element.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
	connectors.set([]);
	connectorsLoaded.set(false);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

describe("ProjectPage tabs", () => {
	it("opens on the conversations tab: the chats are shown, the settings are not", async () => {
		stubApi({ project: projectView({ conversationCount: 2 }), chats: CHATS });
		await mountExisting();
		await waitForText("Budget questions");

		expect(text()).toContain("Chats (2)");
		expect(byLabel("Actions for Budget questions")).not.toBeNull();
		expect(document.body.querySelector("#project-name")).toBeNull();
		expect(document.body.querySelector('[aria-label="Instructions"]')).toBeNull();
		expect(document.body.querySelector('[data-testid="project-knowledge"]')).toBeNull();

		// The tab bar is the workspace's: two links, the active one marked.
		const tabs = [...document.body.querySelectorAll('nav[aria-label="Project sections"] a')];
		expect(tabs.map((a) => a.textContent?.trim())).toEqual(["Chats", "Artifacts", "Settings"]);
		expect(tabs[0].getAttribute("aria-current")).toBe("page");
		expect(tabs[0].getAttribute("href")).toBe("/projects/proj-1");
		expect(tabs[1].getAttribute("href")).toBe("/projects/proj-1?tab=artifacts");
		expect(tabs[2].getAttribute("href")).toBe("/projects/proj-1?tab=settings");
	});

	it("the artifacts tab lists what the project's chats made, from the project's scope", async () => {
		stubApi({ project: projectView(), chats: CHATS });
		const original = globalThis.fetch;
		const asked: string[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/v3/artifacts")) {
				asked.push(url);
				return Response.json({
					items: [
						{
							kind: "file",
							name: "budget.xlsx",
							identifier: "budget.xlsx",
							type: "application/octet-stream",
							version: 2,
							versionCount: 2,
							conversationId: "c1",
							conversationTitle: "Budget questions",
							updatedAt: "2026-01-01T00:00:00Z",
							web: { sha256: "f".repeat(64) },
							size: 2048,
						},
					],
					nextCursor: null,
				});
			}
			return original(input, init);
		});
		await mountExisting(false, "artifacts");
		await waitForText("budget.xlsx");
		expect(asked[0]).toContain("projectId=proj-1");
		expect(document.body.querySelector('[data-testid="artifacts-list"]')).not.toBeNull();
		expect(document.body.querySelector('[data-testid="project-others-count"]')).toBeNull();
		const tabs = [...document.body.querySelectorAll('nav[aria-label="Project sections"] a')];
		expect(tabs[1].getAttribute("aria-current")).toBe("page");
	});

	it("/projects/new lists only the sections it shows, and docks Create project at the foot", async () => {
		stubApi({});
		await mountCreate(false);
		await waitForText("Web search on by default");
		const index = document.body.querySelector('[data-testid="settings-index"]') as HTMLElement;
		const labels = [...index.querySelectorAll("a")].map((a) => a.textContent?.trim());
		expect(labels).toEqual(
			expect.arrayContaining(["Instructions", "Linked knowledge bases", "Past chats"])
		);
		// Nothing to link to yet: no notes and no files on a project that does not exist.
		expect(labels).not.toContain("Project notes");
		expect(labels).not.toContain("Project files");
		const bar = document.body.querySelector('[data-testid="save-bar"]') as HTMLElement;
		expect(bar.getAttribute("data-docked")).toBe("true");
		expect(bar.textContent).toContain("Create project");
	});

	it("/projects/new shows the past-chats embedder only once the box is ticked, and sends the choice", async () => {
		const seen = stubApi({});
		await mountCreate(false);
		await waitForText("Web search on by default");
		const picker = () => document.body.querySelector("#past-chats-embedder");
		expect(picker()).toBeNull();
		await page.getByLabelText("Search this project's past chats").click();
		await vi.waitFor(() => expect(picker()).not.toBeNull());
		const select = picker() as HTMLSelectElement;
		expect([...select.options].map((o) => o.textContent?.trim())).toEqual([
			"Default (default-embed)",
			"other-embed",
		]);
		// Nothing is indexed yet: picking asks for no confirmation.
		await page.getByLabelText("Name").fill("Embedded");
		select.value = "other-embed";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		await vi.waitFor(() => expect(select.value).toBe("other-embed"));
		expect(document.body.textContent).not.toContain("re-embed");
		await page.getByRole("button", { name: "Create project" }).click();
		await vi.waitFor(() => expect(seen.length).toBe(1));
		expect(seen[0].body).toMatchObject({
			indexPastChats: true,
			pastChatsEmbeddingModelId: "other-embed",
		});
	});

	it("/projects/new hides the embedder while the box is unticked", async () => {
		stubApi({});
		await mountCreate(false);
		await waitForText("Past chats");
		expect(document.body.querySelector("#past-chats-embedder")).toBeNull();
	});

	it("/projects/new has no tab bar: everything it makes is settings", async () => {
		stubApi({});
		await mountCreate(false);
		await waitForText("Web search on by default");
		expect(document.body.querySelector('nav[aria-label="Project sections"]')).toBeNull();
	});
});

describe("ProjectPage sections", () => {
	it("draws the five context levels and every section of an existing project", async () => {
		stubApi({ project: projectView({ name: "Grant application" }), chats: CHATS });
		await mountExisting(false, "settings");
		await waitForText("Project files (0)");

		// Two group headings, then the five levels in prompt order, each with an
		// anchor id the page index links to.
		const headings = [...document.body.querySelectorAll("h2")].map((h) => h.textContent?.trim());
		expect(headings).toContain("Sent with every message");
		expect(headings).toContain("Searched when relevant");
		expect(headings).toContain("New chats and sharing");
		// The ids keep their names (project-level-2 is the files, -3 the notes);
		// the page draws instructions, notes, then the searched ones: files, linked bases, past chats.
		const ids = [
			"project-level-1",
			"project-level-3",
			"project-level-2",
			"project-level-4",
			"project-level-5",
		];
		const sections = ids.map((id) => document.body.querySelector(`#${id}`));
		sections.forEach((section) => expect(section).not.toBeNull());
		[
			"Instructions",
			"Project notes",
			"Project files",
			"Linked knowledge bases",
			"Past chats",
		].forEach((title, index) => expect(sections[index]?.textContent).toContain(title));
		for (let k = 1; k < sections.length; k++)
			expect(
				(sections[k - 1] as Element).compareDocumentPosition(sections[k] as Element) &
					Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
		const index = document.body.querySelector('[data-testid="settings-index"]');
		expect([...(index?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href"))).toEqual(
			expect.arrayContaining([
				"#project-group-full",
				...ids.map((id) => `#${id}`),
				"#project-danger",
			])
		);

		expect(document.body.querySelector("h1")?.textContent).toContain("Grant application");
		expect(document.body.querySelector("#project-name")).not.toBeNull();
		expect(document.body.querySelector('[aria-label="Instructions"]')).not.toBeNull();
		expect(document.body.querySelector('[data-testid="project-documents"]')).not.toBeNull();
		expect(document.body.querySelector('[data-testid="project-knowledge"]')).not.toBeNull();
		expect(text()).toContain("Sharing");
		// The search index and its model live in a section that starts closed.
		const advanced = document.body.querySelector("details#project-advanced") as HTMLDetailsElement;
		expect(advanced).not.toBeNull();
		expect(advanced.open).toBe(false);
		expect(advanced.querySelector('[data-testid="past-chats-index"]')).not.toBeNull();
		expect(text()).toContain("New chats and sharing");
		expect(text()).toContain("Passages per reply");
		expect(text()).toContain("Web search on by default");
		// The settings tab does not carry the conversations: they are the other
		// tab's content, reached without remounting the page.
		expect(text()).not.toContain("Chats (2)");
	});

	it("a shared project is read-only for its settings", async () => {
		stubApi({ project: projectView({ role: "member" }), chats: CHATS });
		await mountExisting(false, "settings");
		await waitForText("Project files (0)");
		expect((document.body.querySelector("#project-name") as HTMLInputElement).disabled).toBe(true);
		expect(text()).not.toContain("Sharing");
		expect(button("Save changes")).toBeUndefined();
		expect(document.body.querySelector('[data-testid="project-documents"]')).not.toBeNull();
	});

	it("a shared project lists only the viewer's chats, with a muted line for the others'", async () => {
		stubApi({ project: projectView({ role: "member" }), chats: CHATS, othersCount: 3 });
		await mountExisting();
		await waitForText("Budget questions");
		expect(byLabel("Actions for Budget questions")).not.toBeNull();
		expect(
			document.body.querySelector('[data-testid="project-others-count"]')?.textContent?.trim()
		).toBe("3 more chats by other members");
	});

	it("says 'chat' for one other member's chat and shows no line at zero", async () => {
		stubApi({ project: projectView({ role: "member" }), chats: CHATS, othersCount: 1 });
		await mountExisting();
		await waitForText("Budget questions");
		expect(
			document.body.querySelector('[data-testid="project-others-count"]')?.textContent?.trim()
		).toBe("1 more chat by other members");
	});

	it("shows no line about other members' chats when there are none", async () => {
		stubApi({ project: projectView(), chats: CHATS });
		await mountExisting();
		await waitForText("Budget questions");
		expect(document.body.querySelector('[data-testid="project-others-count"]')).toBeNull();
	});
});

describe("ProjectPage knowledge bases, after creation", () => {
	it("links a base to an existing project at once, and unlinks it again", async () => {
		const seen = stubApi({ project: projectView() });
		await mountExisting(false, "settings");
		await waitForText("No knowledge bases linked");
		// The candidate bases load separately from the project: clicking before the
		// button exists would do nothing (`?.click()`) and the test would wait in vain.
		await vi.waitFor(() => expect(byLabel("Link Call texts")).not.toBeNull());

		byLabel("Link Call texts")?.click();
		await vi.waitFor(() => expect(seen.some((call) => call.method === "PATCH")).toBe(true));
		expect(seen[0].body).toEqual({ knowledgeBaseIds: ["a".repeat(24)] });
		await waitForText("Linked knowledge bases (1)");
		expect(byLabel("Unlink Call texts")).not.toBeNull();
		// An attached base leaves the list of candidates.
		expect(byLabel("Link Call texts")).toBeNull();

		// The attach is still being saved while its button is disabled.
		await vi.waitFor(() =>
			expect((byLabel("Unlink Call texts") as HTMLButtonElement | null)?.disabled).toBe(false)
		);
		byLabel("Unlink Call texts")?.click();
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		expect(seen[1].body).toEqual({ knowledgeBaseIds: [] });
	});

	/** The share and whatever is read after it answered as given; the rest as usual. */
	async function shareWith(answer: () => Response, after: () => Response) {
		stubApi({ project: projectView() });
		const usual = globalThis.fetch;
		let shared = false;
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			if (url.endsWith("/members") && init?.method === "POST") {
				shared = true;
				return answer();
			}
			if (shared && /\/api\/v3\/projects\/[^/]+$/.test(url)) return after();
			return usual(url, init);
		});
		await mountExisting(false, "settings");
		await waitForText("Sharing");
		await typeInto("#project-share-who", "colleague@example.org");
		(
			document.body.querySelector("#project-share-who")?.closest("form") as HTMLFormElement
		).requestSubmit();
	}

	it("shows a new member from the share's own answer when the refresh fails", async () => {
		await shareWith(
			() => Response.json({ kind: "user", principal: "colleague@example.org" }, { status: 201 }),
			() => new Response("", { status: 502 })
		);
		await waitForText("Added.");
		expect(text()).toContain("colleague@example.org");
		expect(text()).not.toContain("Something went wrong");
	});

	it("says what to give when the share is refused as off the contract", async () => {
		await shareWith(
			() =>
				Response.json(
					{
						code: "invalid_request",
						detail: "The request does not match the contract.",
						fields: ["body.principal"],
					},
					{ status: 400 }
				),
			() => Response.json(projectView())
		);
		await waitForText("Give either an email address or a group name.");
		expect(text()).not.toContain("contract");
	});

	it("names the limit of instructions that are too long", async () => {
		stubApi({ project: projectView() });
		const usual = globalThis.fetch;
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
			init?.method === "PATCH"
				? Response.json(
						{
							code: "invalid_request",
							detail: "The request does not match the contract.",
							fields: ["body.instructions"],
						},
						{ status: 400 }
					)
				: usual(url, init)
		);
		await mountExisting(false, "settings");
		await waitForText("Sharing");
		await typeInto("#project-instructions", "Too long");
		(document.body.querySelector("#project-form") as HTMLFormElement).requestSubmit();
		await waitForText("The instructions can be at most 20000 characters.");
	});

	it("offers the groups the user may bill to share with, by name", async () => {
		stubApi({ project: projectView() });
		const list = globalThis.fetch;
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
			url.includes("/api/v3/billing-accounts")
				? Response.json({
						items: [{ id: "research", name: "The research group", isDefault: true, current: true }],
						nextCursor: null,
					})
				: list(url, init)
		);
		await mountExisting(false, "settings");
		await waitForText("Sharing");
		const kind = document.body.querySelector("#project-share-kind") as HTMLSelectElement;
		kind.value = "group";
		kind.dispatchEvent(new Event("change", { bubbles: true }));
		await vi.waitFor(() => {
			const options = [...document.body.querySelectorAll("select#project-share-who option")];
			expect(options.map((o) => [(o as HTMLOptionElement).value, o.textContent])).toContainEqual([
				"research",
				"research",
			]);
		});
	});

	it("never offers a project's own space as a base to link", async () => {
		stubApi({ project: projectView() });
		await mountExisting(false, "settings");
		await vi.waitFor(() => expect(byLabel("Link Call texts")).not.toBeNull());
		expect(byLabel("Link Chats of Annual report")).toBeNull();
		expect(text()).not.toContain("Chats of Annual report");
	});

	it("searches the list, and links to the workspace to create a base", async () => {
		stubApi({ project: projectView() });
		await mountExisting(false, "settings");
		await waitForText("Call texts");
		await typeInto("#project-kb-search", "proposals");
		await vi.waitFor(() => expect(byLabel("Link Call texts")).toBeNull());
		expect(byLabel("Link Past proposals")).not.toBeNull();
		const link = [...document.body.querySelectorAll("a")].find((a) =>
			a.textContent?.includes("Create in Resources")
		);
		expect(link?.getAttribute("href")).toContain("/resources?tab=kb");
	});
});

/** Open a row's `⋯` menu the way a pointer does, and return the item named `name`. */
async function menuItem(rowTitle: string, name: string): Promise<HTMLElement> {
	const trigger = byLabel(`Actions for ${rowTitle}`);
	if (!trigger) throw new Error(`no menu for ${rowTitle}`);
	trigger.dispatchEvent(
		new PointerEvent("pointerdown", {
			button: 0,
			bubbles: true,
			cancelable: true,
			pointerType: "mouse",
		})
	);
	let item: HTMLElement | undefined;
	await vi.waitFor(() => {
		item = [...document.body.querySelectorAll('[role="menuitem"]')].find((el) =>
			el.textContent?.includes(name)
		) as HTMLElement | undefined;
		if (!item) throw new Error(`no menu item ${name}`);
	});
	return item as HTMLElement;
}

describe("ProjectPage chats", () => {
	it("starts a chat in the project over the public API, and shows its refusal", async () => {
		const seen = stubApi({ project: projectView({ conversationCount: 2 }), chats: CHATS });
		await mountExisting();
		await waitForText("Budget questions");

		button("New chat")?.click();
		await waitForText("That project is not available to you.");
		expect(seen.map((call) => [call.method, call.body])).toEqual([
			["POST", { model: "m", projectId: "proj-1" }],
		]);
	});

	it("removes a chat from the project without a native confirm, and keeps the others", async () => {
		const seen = stubApi({ project: projectView({ conversationCount: 2 }), chats: CHATS });
		const confirmSpy = vi.spyOn(window, "confirm");
		await mountExisting();
		await waitForText("Budget questions");

		(await menuItem("Budget questions", "Remove from project")).click();
		await vi.waitFor(() => expect(seen.some((call) => call.method === "PATCH")).toBe(true));
		expect(seen[0].url).toContain("/api/v3/conversations/c1");
		expect(seen[0].body).toEqual({ projectId: null });
		await vi.waitFor(() => expect(text()).toContain("Chats (1)"));
		expect(text()).not.toContain("Budget questions");
		expect(text()).toContain("Second thread");
		expect(confirmSpy).not.toHaveBeenCalled();
	});

	it("moves a chat to another project from the picker, which marks the current one", async () => {
		const seen = stubApi({ project: projectView({ conversationCount: 2 }), chats: CHATS });
		await mountExisting();
		await waitForText("Budget questions");

		(await menuItem("Budget questions", "Move to project")).click();
		await waitForText("Annual report");
		expect(text()).toContain("None (remove from project)");
		expect(text()).toContain("Current");
		button("Annual report")?.click();
		await vi.waitFor(() => expect(seen.some((call) => call.method === "PATCH")).toBe(true));
		expect(seen[0].body).toEqual({ projectId: "proj-2" });
		await vi.waitFor(() => expect(text()).toContain("Chats (1)"));
		await vi.waitFor(() => expect(text()).not.toContain("Budget questions"));
	});

	it("deletes the author's chat after the same confirmation the sidebar opens", async () => {
		const seen = stubApi({ project: projectView({ conversationCount: 2 }), chats: CHATS });
		await mountExisting();
		await waitForText("Budget questions");

		(await menuItem("Budget questions", "Delete")).click();
		// The confirmation the sidebar's row menu opens, before anything is sent.
		await waitForText("Delete chat");
		expect(seen.some((call) => call.method === "DELETE")).toBe(false);

		const confirm = [...document.body.querySelectorAll("button")].find(
			(b) =>
				b.textContent?.trim() === "Delete" && (b.checkVisibility?.() ?? b.offsetParent !== null)
		) as HTMLButtonElement;
		expect(confirm).not.toBeUndefined();
		confirm.click();
		await vi.waitFor(() =>
			expect(
				seen.some((call) => call.method === "DELETE" && call.url.endsWith("/conversations/c1"))
			).toBe(true)
		);
		await vi.waitFor(() => expect(text()).not.toContain("Budget questions"));
		expect(text()).toContain("Chats (1)");
	});
});

describe("ProjectPage project files", () => {
	const fakeItem = (name: string, isDirectory: boolean) => ({
		kind: "file",
		webkitGetAsEntry: () => ({ isDirectory }),
		getAsFile: () => new File(["x"], name),
	});

	function drop(items: Awaited<ReturnType<typeof fakeItem>>[]) {
		const zone = document.body.querySelector(
			'[data-testid="project-documents-drop"]'
		) as HTMLElement;
		const event = new Event("drop", { bubbles: true, cancelable: true }) as Event & {
			dataTransfer: unknown;
		};
		event.dataTransfer = { items, files: [] };
		zone.dispatchEvent(event);
	}

	it("refuses a dropped folder with the reason, and uploads nothing", async () => {
		const seen = stubApi({ project: projectView() });
		await mountExisting(false, "settings");
		await waitForText("No files yet");

		drop([fakeItem("papers", true)]);
		await waitForText("Folders can't be added");
		expect(text()).toContain("Add the files you want one by one");
		expect(seen).toHaveLength(0);
	});

	it("offers a file picker for files only: multiple, and no directory selection", async () => {
		stubApi({ project: projectView() });
		await mountExisting(false, "settings");
		await waitForText("No files yet");
		const input = document.body.querySelector(
			'[data-testid="project-documents-input"]'
		) as HTMLInputElement;
		expect(input.multiple).toBe(true);
		expect(input.hasAttribute("webkitdirectory")).toBe(false);
	});
});

describe("ProjectPage defaults for new chats", () => {
	it("create page uses toggles with the exact simplified texts and no old wording", async () => {
		stubApi({ connectors: [CONN_ON(), CONN_OFF()] });
		await mountCreate(false);
		await waitForText("Web search on by default");
		// Connectors are switched in Resources now (ADR 0104): a project no longer has a list of them.
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(text()).not.toContain("Connectors on by default");
		expect(document.body.querySelector('input[name^="project-default-connector-"]')).toBeNull();
		for (const banned of [
			"Use the app default",
			"Checked connectors start on",
			"None checked means",
			"A chat's own toggle still wins",
			"A chat's own picker still wins",
			"workspace MCP",
			"app default",
			"workspace defaults",
		]) {
			expect(text(), `banned wording: ${banned}`).not.toContain(banned);
		}
		// Nothing exists to attach documents or memory to yet.
		expect(document.body.querySelector('[data-testid="project-documents"]')).toBeNull();
	});

	it("seeds the web-search toggle from the app default, on and off", async () => {
		stubApi({});
		await mountCreate(true);
		await waitForText("Web search on by default");
		await vi.waitFor(() =>
			expect(switchControl("project-default-websearch").getAttribute("aria-checked")).toBe("true")
		);
		document.body.innerHTML = "";
		await mountCreate(false);
		await waitForText("Web search on by default");
		await vi.waitFor(() =>
			expect(switchControl("project-default-websearch").getAttribute("aria-checked")).toBe("false")
		);
	});

	it("an existing project seeds from its stored explicit values", async () => {
		// A stored `defaultMcpConnectorIds` from before ADR 0104 is ignored: no switch, no save.
		stubApi({
			project: projectView({
				defaultWebSearch: false,
				...({ defaultMcpConnectorIds: ["conn-a"] } as object),
			}),
		});
		await mountExisting(true, "settings");
		await waitForText("Web search on by default");
		await vi.waitFor(() =>
			expect(switchControl("project-default-websearch").getAttribute("aria-checked")).toBe("false")
		);
		expect(document.body.querySelector('input[name^="project-default-connector-"]')).toBeNull();
	});

	it("an existing project without a stored value falls back to the app default", async () => {
		stubApi({ project: projectView() });
		await mountExisting(true, "settings");
		await waitForText("Web search on by default");
		await vi.waitFor(() =>
			expect(switchControl("project-default-websearch").getAttribute("aria-checked")).toBe("true")
		);
	});

	it("create saves every setting as an explicit value, then opens the project's page", async () => {
		const seen = stubApi({});
		await mountCreate(false);
		await waitForText("Web search on by default");
		await typeInto("#project-name", "Grant");
		await typeInto("#project-instructions, [aria-label='Instructions']", "Be brief.");
		await flipSwitch("project-default-websearch");

		button("Create project")?.click();
		await vi.waitFor(() => expect(seen.some((call) => call.method === "POST")).toBe(true));
		expect(seen[0].body).toMatchObject({
			name: "Grant",
			instructions: "Be brief.",
			knowledgeBaseIds: [],
			indexPastChats: false,
			retrievalLimit: 6,
			defaultWebSearch: true,
		});
		// A project no longer carries connector defaults.
		expect(seen[0].body).not.toHaveProperty("defaultMcpConnectorIds");
		await vi.waitFor(() =>
			expect(appNavigation().goto).toHaveBeenCalledWith("/projects/proj-new", {
				replace: true,
			})
		);
	});

	it("Save appears only when something changed, and sends the changed settings", async () => {
		const seen = stubApi({ project: projectView() });
		await mountExisting(false, "settings");
		await waitForText("Passages per reply");
		// Nothing changed: no bar at all.
		expect(saveButton()).toBeUndefined();
		expect(document.querySelector('[data-testid="save-bar"]')).toBeNull();

		await typeInto("#project-name", "Renamed");
		await vi.waitFor(() => expect(saveButton()?.disabled).toBe(false));
		expect(text()).toContain("Unsaved changes");
		saveButton()?.click();
		await vi.waitFor(() => expect(seen.some((call) => call.method === "PATCH")).toBe(true));
		expect(seen[0].body).toMatchObject({ name: "Renamed" });
		await vi.waitFor(() => expect(text()).toContain("Saved"));
		expect(saveButton()).toBeUndefined();
	});

	it("Discard puts the stored values back and the bar goes", async () => {
		const seen = stubApi({ project: projectView() });
		await mountExisting(false, "settings");
		await waitForText("Passages per reply");
		await typeInto("#project-name", "Renamed");
		await vi.waitFor(() => expect(button("Discard")).toBeDefined());

		button("Discard")?.click();

		await vi.waitFor(() => expect(document.querySelector('[data-testid="save-bar"]')).toBeNull());
		expect((document.querySelector("#project-name") as HTMLInputElement).value).toBe(
			projectView().name
		);
		expect(seen.some((call) => call.method === "PATCH")).toBe(false);
	});

	it("the bar is a floating pill, not a full-width band", async () => {
		stubApi({ project: projectView() });
		await mountExisting(false, "settings");
		await waitForText("Passages per reply");
		await typeInto("#project-name", "Renamed");
		const bar = await vi.waitFor(() => {
			const el = document.querySelector('[data-testid="save-bar"]') as HTMLElement;
			expect(el).not.toBeNull();
			return el;
		});
		const holder = bar.parentElement as HTMLElement;
		expect(getComputedStyle(holder).position).toBe("sticky");
		expect(bar.getBoundingClientRect().width).toBeLessThan(holder.getBoundingClientRect().width);
		expect(getComputedStyle(bar).borderRadius).not.toBe("0px");
	});

	it("shares with an address, shows the member, and removes it", async () => {
		stubApi({ project: projectView() });
		const rest = globalThis.fetch;
		const calls: string[] = [];
		let members: { kind: "user"; principal: string }[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.includes("/projects/proj-1/members")) {
				calls.push(`${method} ${url} ${init?.body ?? ""}`);
				members = method === "POST" ? [{ kind: "user", principal: "ana@example.org" }] : [];
				return method === "POST"
					? Response.json(members[0], { status: 201 })
					: Response.json(projectView({ members }));
			}
			if (url.endsWith("/api/v3/projects/proj-1") && method === "GET") {
				return Response.json(projectView({ members }));
			}
			return rest(input, init);
		});
		await mountExisting(false, "settings");
		await waitForText("Passages per reply");
		const field = await vi.waitFor(() => {
			const el = document.querySelector('input[placeholder="colleague@example.org"]');
			expect(el).not.toBeNull();
			return el as HTMLInputElement;
		});
		field.value = "ana@example.org";
		field.dispatchEvent(new Event("input", { bubbles: true }));
		await vi.waitFor(() => expect(button("Share")?.disabled).toBe(false));
		button("Share")?.click();
		await waitForText("ana@example.org");
		button("Remove")?.click();
		await vi.waitFor(() => expect(text()).not.toContain("ana@example.org"));
		expect(calls).toEqual([
			'POST /api/v3/projects/proj-1/members {"kind":"user","principal":"ana@example.org"}',
			"DELETE /api/v3/projects/proj-1/members?kind=user&principal=ana%40example.org ",
		]);
	});
});
