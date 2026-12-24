import ProjectsBranch from "./ProjectsBranch.svelte";
import { renderWithApp, appNavigation } from "#lib/components/__tests__/renderWithApp.ts";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import { chatDrag } from "#lib/stores/chatDrag.svelte.ts";
import { projectsChanged } from "#lib/stores/projectsRevision.ts";
import { ACTIVE_GENERATIONS_CONTEXT_KEY } from "#lib/stores/activeGenerations.svelte.ts";
import {
	CONVERSATIONS_CONTEXT_KEY,
	newConversationsStore,
} from "#lib/stores/conversations.svelte.ts";
import { clearProjectsCache } from "#lib/stores/projectsTreeCache.svelte.ts";
import { PROJECTS_TREE_OPEN_KEY } from "#lib/utils/projectsTreeOpen.ts";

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
 * trust check.
 */
const fireTap = (el: HTMLElement) => {
	el.focus();
	el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
};

/** A project the sidebar can render, owned, with two chats already in it. */
const project = {
	id: "6aa7a824963f78d43f6764a0",
	name: "Mortgage",
	description: "",
	instructions: "",
	knowledgeBaseIds: [] as string[],
	indexPastChats: false,
	retrievalLimit: 6,
	role: "owner",
	shared: false,
	conversationCount: 2,
	othersCount: 0,
	updatedAt: new Date().toISOString(),
};

const existingChat = {
	id: "conv-1",
	title: "First chat",
	model: "model-a",
	updatedAt: new Date().toISOString(),
};

/**
 * The modals the rows open mount through a Portal and, on mount, mark
 * `#app` inert. The test harness renders into a bare div, so provide that
 * element first and render into it.
 */
async function renderBranch(model: string) {
	let host = document.getElementById("app");
	if (!host) {
		host = document.createElement("div");
		host.id = "app";
		document.body.appendChild(host);
	}
	const mounted = await renderWithApp(
		ProjectsBranch,
		{},
		{
			page: { params: {}, data: { models: [{ id: model }] } },
			baseElement: host,
			...settingsContext(model),
		}
	);
	return { ...mounted, container: host };
}

let convsStore = newConversationsStore();

const settingsContext = (activeModel: string) => ({
	context: new Map<string, unknown>([
		["settings", writable({ activeModel })],
		[CONVERSATIONS_CONTEXT_KEY, (convsStore = newConversationsStore())],
		// NavConversationItem asks this store for the live-turn badge. The class
		// is not exported, but the shape the rows read is just these.
		[
			ACTIVE_GENERATIONS_CONTEXT_KEY,
			{
				has: () => false,
				setRunning: () => undefined,
			} as {
				has: (id: string | object) => boolean;
				setRunning: (ids: string[]) => void;
			},
		],
	]),
});

let posts: Array<{ url: string; body: Record<string, unknown> }>;

/** When set, a DELETE of a conversation answers this status instead of 200. */
let deleteStatus = 200;

function stubFetch(listed: unknown, existingChats: unknown, createStatus = 200, othersCount = 0) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string | URL, init?: RequestInit) => {
			const href = String(url);
			const method = init?.method ?? "GET";
			if (href.includes("/api/v3/projects?") && method === "GET") {
				return new Response(JSON.stringify({ items: [project], nextCursor: null }), {
					status: 200,
				});
			}
			if (href.endsWith("/api/v3/conversations") && method === "POST") {
				posts.push({
					url: href.replace(/^https?:\/\/[^/]+/, ""),
					body: JSON.parse(String(init?.body)) as Record<string, unknown>,
				});
				return Response.json(
					createStatus === 200
						? { id: "conv-42" }
						: {
								code: "limit_reached",
								detail: "You have reached the maximum number of conversations.",
							},
					{ status: createStatus }
				);
			}
			if (href.includes("/projects/") && href.includes("/conversations?") && method === "GET") {
				return new Response(
					JSON.stringify({ items: existingChats ?? [], nextCursor: null, othersCount }),
					{ status: 200 }
				);
			}
			if (href.match(/\/api\/v3\/conversations\/(conv-1|conv-42)$/) && method !== "GET") {
				posts.push({
					url: href.replace(/^https?:\/\/[^/]+/, ""),
					body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
				});
				if (method === "DELETE" && deleteStatus !== 200) {
					return Response.json(
						{ code: "not_found", detail: "Conversation not found." },
						{ status: deleteStatus }
					);
				}
				if (method === "DELETE") return new Response(null, { status: 204 });
				return new Response(JSON.stringify({ success: true }), { status: 200 });
			}
			throw new Error(`unexpected fetch: ${method} ${href}`);
		})
	);
}

beforeEach(() => {
	posts = [];
	deleteStatus = 200;
	clearProjectsCache();
	// What is open is remembered per browser: every test starts closed.
	localStorage.removeItem(PROJECTS_TREE_OPEN_KEY);
});

afterEach(() => {
	localStorage.removeItem(PROJECTS_TREE_OPEN_KEY);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	document.getElementById("app")?.remove();
});

/** The project row's chevron: the row's label is a link now, so the button has no text. */
const folderToggle = (container: HTMLElement) =>
	[...container.querySelectorAll("button")].find((b) =>
		/^(Expand|Collapse) Mortgage$/.test(b.getAttribute("aria-label") ?? "")
	);

const openBranch = async (container: HTMLElement) => {
	find(container, "button").click();
	await vi.waitFor(() => expect(container.textContent).toContain("Mortgage"));
};

describe("ProjectsBranch: dropping a sidebar chat on a project", () => {
	it("moves the chat into the project and opens the folder", async () => {
		stubFetch(undefined, [existingChat]);
		const { container } = await renderBranch("model-a");
		await openBranch(container);
		const folder = folderToggle(container);
		const row = folder?.parentElement;
		if (!row) throw new Error("no folder row for the project");

		chatDrag.current = { id: "conv-42", title: "Loose chat" };
		row.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true }));
		row.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true }));

		await vi.waitFor(() =>
			expect(posts).toEqual([
				{ url: "/api/v3/conversations/conv-42", body: { projectId: project.id } },
			])
		);
		await vi.waitFor(() => expect(container.textContent).toContain("First chat"));
		expect(chatDrag.current).toBeNull();
	});

	it("ignores a chat that is already in that project", async () => {
		stubFetch(undefined, [existingChat]);
		const { container } = await renderBranch("model-a");
		await openBranch(container);
		const folder = folderToggle(container);
		const row = folder?.parentElement;
		if (!row) throw new Error("no folder row for the project");

		chatDrag.current = { id: "conv-1", title: "First chat", projectId: project.id };
		row.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(posts).toEqual([]);
		chatDrag.current = null;
	});
});

describe("ProjectsBranch: a folder never shows what is older than the last change", () => {
	const folderButton = (container: HTMLElement) => folderToggle(container);

	it("keeps the newer list when an older read of the folder lands after it", async () => {
		// The folder is opened (read 1, slow), then a move bumps the revision and
		// the tree reloads (read 2, fast). Read 1's answer, the list from before
		// the move, arrives last and must not replace read 2's.
		const releases: Array<() => void> = [];
		let chatReads = 0;
		const moved = { ...existingChat, id: "conv-moved", title: "Moved in" };
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string | URL) => {
				const href = String(url);
				if (href.includes("/api/v3/projects?")) {
					return new Response(JSON.stringify({ items: [project], nextCursor: null }), {
						status: 200,
					});
				}
				if (href.includes("/conversations?")) {
					chatReads += 1;
					if (chatReads === 1) {
						await new Promise<void>((resolve) => releases.push(resolve));
						return new Response(
							JSON.stringify({ items: [existingChat], nextCursor: null, othersCount: 0 }),
							{ status: 200 }
						);
					}
					return new Response(
						JSON.stringify({ items: [moved], nextCursor: null, othersCount: 0 }),
						{ status: 200 }
					);
				}
				throw new Error(`unexpected fetch: ${href}`);
			})
		);
		const { container } = await renderBranch("model-a");
		await openBranch(container);
		folderButton(container)?.click();
		await vi.waitFor(() => expect(chatReads).toBe(1));

		projectsChanged();
		await vi.waitFor(() => expect(container.textContent).toContain("Moved in"));
		releases.forEach((release) => release());
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(container.textContent).toContain("Moved in");
		expect(container.textContent).not.toContain("First chat");
	});

	it("says it could not read a folder, instead of calling it empty, and retries on a click", async () => {
		let failing = true;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string | URL) => {
				const href = String(url);
				if (href.includes("/api/v3/projects?")) {
					return new Response(JSON.stringify({ items: [project], nextCursor: null }), {
						status: 200,
					});
				}
				if (href.includes("/conversations?")) {
					return failing
						? new Response("{}", { status: 502 })
						: new Response(
								JSON.stringify({ items: [existingChat], nextCursor: null, othersCount: 0 }),
								{ status: 200 }
							);
				}
				throw new Error(`unexpected fetch: ${href}`);
			})
		);
		const { container } = await renderBranch("model-a");
		await openBranch(container);
		folderButton(container)?.click();
		await vi.waitFor(() => expect(container.textContent).toContain("Could not load chats"));
		expect(container.textContent).not.toContain("No chats yet");

		failing = false;
		const retry = [...container.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Could not load chats")
		);
		retry?.click();
		await vi.waitFor(() => expect(container.textContent).toContain("First chat"));
	});
});

describe("ProjectsBranch: starting a chat from the row", () => {
	it("the + creates the conversation with the project attached and navigates to it", async () => {
		stubFetch(undefined, undefined);
		const { container } = await renderBranch("model-b");
		await openBranch(container);

		const plus = find(container, 'button[title="New chat"]');
		plus.click();
		await vi.waitFor(() => expect(appNavigation().goto).toHaveBeenCalled());

		expect(posts).toEqual([
			{ url: "/api/v3/conversations", body: { model: "model-b", projectId: project.id } },
		]);
		expect(appNavigation().goto).toHaveBeenCalledWith("/conversation/conv-42");
		// No project page was opened: the point of the row's own +.
		expect(appNavigation().goto).not.toHaveBeenCalledWith(expect.stringContaining("/projects/"));
	});

	it("shows a muted line for other members' chats in the folder, singular and plural, hidden at 0", async () => {
		for (const [count, expected] of [
			[2, "2 more chats by other members"],
			[1, "1 more chat by other members"],
		] as const) {
			stubFetch(undefined, [existingChat], 200, count);
			const { container, unmount } = await renderBranch("model-a");
			await openBranch(container);
			folderToggle(container)?.click();
			await vi.waitFor(() =>
				expect(find(container, '[data-testid="project-others-count"]').textContent?.trim()).toBe(
					expected
				)
			);
			unmount();
			document.getElementById("app")?.remove();
			localStorage.removeItem(PROJECTS_TREE_OPEN_KEY);
			clearProjectsCache();
		}
		stubFetch(undefined, [existingChat], 200, 0);
		const { container } = await renderBranch("model-a");
		await openBranch(container);
		folderToggle(container)?.click();
		await vi.waitFor(() => expect(container.textContent).toContain("First chat"));
		expect(container.querySelector('[data-testid="project-others-count"]')).toBeNull();
	});

	it("starting from an empty folder works from the row itself, not the project page", async () => {
		stubFetch(undefined, []);
		const { container } = await renderBranch("model-a");
		await openBranch(container);

		// opening the folder lists nothing
		const folder = folderToggle(container);
		if (!folder) throw new Error("no folder row for the project");
		folder.click();
		const empty = await vi.waitFor(
			() => find(container, 'button[title="Start a chat"]') // "No chats yet"
		);
		empty.click();
		await vi.waitFor(() => expect(appNavigation().goto).toHaveBeenCalled());

		expect(posts).toEqual([
			{ url: "/api/v3/conversations", body: { model: "model-a", projectId: project.id } },
		]);
		expect(appNavigation().goto).not.toHaveBeenCalledWith(expect.stringContaining("/projects/"));
	});

	it("a failed create says why and does not navigate", async () => {
		stubFetch(undefined, undefined, 409);
		const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
		const { container } = await renderBranch("model-a");
		await openBranch(container);

		find(container, 'button[title="New chat"]').click();
		await vi.waitFor(() =>
			expect(alert).toHaveBeenCalledWith("You have reached the maximum number of conversations.")
		);
		expect(appNavigation().goto).not.toHaveBeenCalled();
	});

	it("a project chat's title arrives live, without a reload", async () => {
		stubFetch(undefined, [{ ...existingChat, title: "New chat" }]);
		const { container } = await renderBranch("model-a");
		await openBranch(container);
		const folder = folderToggle(container);
		if (!folder) throw new Error("no folder row for the project");
		folder.click();
		const rail = await vi.waitFor(() => {
			const el = container.querySelector<HTMLElement>(".border-l");
			if (!el) throw new Error("no project chat guide rail yet");
			return el;
		});
		expect(rail.textContent).toContain("New chat");

		// What the chat page does when the first generation names the chat.
		convsStore.update("conv-1", { title: "Mortgage rates compared" });
		await vi.waitFor(() => expect(rail.textContent).toContain("Mortgage rates compared"));
	});

	it("a chat's own menu renames it in place", async () => {
		stubFetch(undefined, [existingChat]);
		const { container } = await renderBranch("model-a");
		await openBranch(container);

		// open the folder, the chat row appears with its `⋯`
		const folder = folderToggle(container);
		if (!folder) throw new Error("no folder row for the project");
		folder.click();
		const rail = await vi.waitFor(() => {
			const el = container.querySelector<HTMLElement>(".border-l");
			if (!el) throw new Error("no project chat guide rail yet");
			return el;
		});
		expect(rail.textContent).toContain("First chat");
		const menu = await vi.waitFor(() => find(container, 'button[title="More options"]'));
		fireTap(menu);

		const rename = await vi.waitFor(() => {
			const el = [...document.querySelectorAll("[role='menuitem']")].find((b) =>
				b.textContent?.includes("Rename")
			);
			if (!el) throw new Error("no rename item yet");
			return el as HTMLElement;
		});
		// bits-ui items select on Enter (their own keydown handler) or a
		// detail-0 click; a synthetic keydown reaches both.
		rename.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

		// The rename modal mounts through a Portal into document.body and focuses
		// its input on a timer; wait for the input to exist, then type into it.
		const input = await vi.waitFor(() => {
			const el = document.querySelector<HTMLInputElement>("input#conv-title");
			if (!el) throw new Error("no rename input yet");
			return el;
		});
		input.value = "Renamed chat";
		input.dispatchEvent(new Event("input", { bubbles: true }));

		const save = [...document.querySelectorAll("button")].find((b) => b.textContent === "Save");
		if (!save) throw new Error("no save button");
		save.click();

		await vi.waitFor(() =>
			expect(posts).toEqual([
				{
					url: "/api/v3/conversations/conv-1",
					body: { title: "Renamed chat" },
				},
			])
		);
		await vi.waitFor(() => expect(container.textContent).toContain("Renamed chat"));
	});

	it("a chat's own menu deletes it, and the folder updates at once", async () => {
		stubFetch(undefined, [existingChat]);
		const { container } = await renderBranch("model-a");
		await openBranch(container);

		const folder = folderToggle(container);
		if (!folder) throw new Error("no folder row for the project");
		folder.click();
		const menu = await vi.waitFor(() => find(container, 'button[title="More options"]'));
		fireTap(menu);

		const del = await vi.waitFor(() => {
			const el = [...document.querySelectorAll("[role='menuitem']")].find((b) =>
				b.textContent?.includes("Delete")
			);
			if (!el) throw new Error("no delete item yet");
			return el as HTMLElement;
		});
		del.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

		const confirm = await vi.waitFor(() => {
			const el = [...document.querySelectorAll("button")].find((b) => b.textContent === "Delete");
			if (!el) throw new Error("no confirm button yet");
			return el as HTMLElement;
		});
		confirm.click();

		await vi.waitFor(() =>
			expect(posts).toEqual([{ url: "/api/v3/conversations/conv-1", body: {} }])
		);
		// gone from the folder; the count follows
		await vi.waitFor(() => expect(container.textContent).not.toContain("First chat"));
		await vi.waitFor(() => {
			const el = [...container.querySelectorAll("span")].find((s) => s.textContent === "1");
			if (!el) throw new Error("no count badge yet");
		});
	});
});

describe("ProjectsBranch: a refused chat delete", () => {
	it("puts the row and the count back, says so, and stays on the page", async () => {
		deleteStatus = 404;
		const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
		stubFetch(undefined, [existingChat]);
		const { container } = await renderBranch("model-a");
		await openBranch(container);

		const folder = folderToggle(container);
		if (!folder) throw new Error("no folder row for the project");
		folder.click();
		const menu = await vi.waitFor(() => find(container, 'button[title="More options"]'));
		fireTap(menu);
		const del = await vi.waitFor(() => {
			const el = [...document.querySelectorAll("[role='menuitem']")].find((b) =>
				b.textContent?.includes("Delete")
			);
			if (!el) throw new Error("no delete item yet");
			return el as HTMLElement;
		});
		del.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		const confirm = await vi.waitFor(() => {
			const el = [...document.querySelectorAll("button")].find((b) => b.textContent === "Delete");
			if (!el) throw new Error("no confirm button yet");
			return el as HTMLElement;
		});
		confirm.click();

		await vi.waitFor(() =>
			expect(alert).toHaveBeenCalledWith("Could not delete the chat. Try again.")
		);
		expect(container.textContent).toContain("First chat");
		expect(appNavigation().goto).not.toHaveBeenCalled();
	});
});

describe("ProjectsBranch: managing a project is a page, not an overlay", () => {
	it("the header + goes to /projects/new", async () => {
		stubFetch(undefined, undefined);
		const { container } = await renderBranch("model-a");
		await openBranch(container);

		find(container, 'button[title="New project"]').click();
		await vi.waitFor(() => expect(appNavigation().goto).toHaveBeenCalledWith("/projects/new"));
	});

	it("the row's menu has one entry, Settings, which goes to the project's page, beside Delete", async () => {
		stubFetch(undefined, undefined);
		const { container } = await renderBranch("model-a");
		await openBranch(container);

		find(container, 'button[aria-label="Manage Mortgage"]').click();
		const items = await vi.waitFor(() => {
			const found = [...document.querySelectorAll("[role='menuitem']")];
			if (found.length === 0) throw new Error("menu not open yet");
			return found as HTMLElement[];
		});
		expect(items.map((item) => item.textContent?.trim())).toEqual(["Settings", "Delete"]);

		items[0].click();
		await vi.waitFor(() =>
			expect(appNavigation().goto).toHaveBeenCalledWith(`/projects/${project.id}`)
		);
	});
});

describe("ProjectsBranch: the header opens the list, the chevron opens the branch", () => {
	it("the label is a link to /projects, and following it does not expand the branch", async () => {
		stubFetch(undefined, undefined);
		const { container } = await renderBranch("model-a");

		const link = find(container, 'a[href="/projects"]');
		expect(link.textContent?.trim()).toBe("Projects");
		let followed = false;
		link.addEventListener("click", (event) => {
			followed = !event.defaultPrevented;
			event.preventDefault();
		});
		link.click();

		expect(followed).toBe(true);
		expect(find(container, 'button[aria-label="Expand Projects"]')).toBeTruthy();
		expect(container.textContent).not.toContain("Mortgage");
		// Nothing was asked of the server just to draw the closed branch.
		expect(vi.mocked(fetch)).not.toHaveBeenCalled();
	});

	it("the chevron alone expands (loading the projects) and collapses, without navigating", async () => {
		stubFetch(undefined, undefined);
		const { container } = await renderBranch("model-a");

		find(container, 'button[aria-label="Expand Projects"]').click();
		await vi.waitFor(() => expect(container.textContent).toContain("Mortgage"));
		const collapse = find(container, 'button[aria-label="Collapse Projects"]');
		expect(collapse.getAttribute("aria-expanded")).toBe("true");

		collapse.click();
		await vi.waitFor(() => expect(container.textContent).not.toContain("Mortgage"));
		expect(
			find(container, 'button[aria-label="Expand Projects"]').getAttribute("aria-expanded")
		).toBe("false");
		expect(appNavigation().goto).not.toHaveBeenCalled();
	});

	it("a project row's label links to the project, and the chevron alone folds it", async () => {
		stubFetch(undefined, [existingChat]);
		const { container } = await renderBranch("model-a");
		await openBranch(container);

		const link = find(container, `a[href="/projects/${project.id}"]`);
		expect(link.textContent?.trim()).toBe("Mortgage");
		let followed = false;
		link.addEventListener("click", (event) => {
			followed = !event.defaultPrevented;
			event.preventDefault();
		});
		link.click();
		expect(followed).toBe(true);
		expect(folderToggle(container)?.getAttribute("aria-expanded")).toBe("false");

		folderToggle(container)?.click();
		await vi.waitFor(() =>
			expect(folderToggle(container)?.getAttribute("aria-label")).toBe("Collapse Mortgage")
		);
		expect(folderToggle(container)?.getAttribute("aria-expanded")).toBe("true");
		expect(appNavigation().goto).not.toHaveBeenCalled();
	});

	it("keeps the branch and an open folder open across a remount (the drawer closed and reopened)", async () => {
		stubFetch(undefined, [existingChat]);
		const first = await renderBranch("model-a");
		await openBranch(first.container);
		folderToggle(first.container)?.click();
		await vi.waitFor(() => expect(first.container.textContent).toContain("First chat"));

		// Switching the sidebar to Agents unmounts the chat tree.
		first.unmount();
		document.getElementById("app")?.remove();

		const second = await renderBranch("model-a");
		await vi.waitFor(() => expect(second.container.textContent).toContain("First chat"));
		expect(folderToggle(second.container)?.getAttribute("aria-expanded")).toBe("true");
		expect(
			find(second.container, 'button[aria-label="Collapse Projects"]').getAttribute("aria-expanded")
		).toBe("true");
	});

	it("a folder closed before the remount stays closed, and a deleted project is forgotten", async () => {
		localStorage.setItem(
			PROJECTS_TREE_OPEN_KEY,
			JSON.stringify({ branch: true, projects: ["a-project-that-is-gone"] })
		);
		stubFetch(undefined, [existingChat]);
		const { container } = await renderBranch("model-a");
		await vi.waitFor(() => expect(container.textContent).toContain("Mortgage"));
		expect(folderToggle(container)?.getAttribute("aria-expanded")).toBe("false");
		await vi.waitFor(() =>
			expect(JSON.parse(localStorage.getItem(PROJECTS_TREE_OPEN_KEY) ?? "{}")).toEqual({
				branch: true,
				projects: [],
			})
		);
	});

	it("the + still goes to a new project", async () => {
		stubFetch(undefined, undefined);
		const { container } = await renderBranch("model-a");

		find(container, 'button[title="New project"]').click();
		await vi.waitFor(() => expect(appNavigation().goto).toHaveBeenCalledWith("/projects/new"));
	});
});

describe("ProjectsBranch: deleting the project of the chat on screen", () => {
	/** Delete the project from its row, with "keep chats" as asked, on the page of `open`. */
	async function deleteProject(open: string, keepChats = false) {
		stubFetch(undefined, [existingChat]);
		const answer = globalThis.fetch;
		vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) =>
			init?.method === "DELETE" && String(url).includes("/api/v3/projects/")
				? new Response("{}", { status: 200 })
				: answer(url, init)
		);
		const host = document.createElement("div");
		host.id = "app";
		document.body.appendChild(host);
		const { context } = settingsContext("model-a");
		await renderWithApp(
			ProjectsBranch,
			{},
			{
				page: {
					route: { id: "/conversation/[id]" },
					params: { id: open },
					data: { models: [{ id: "model-a" }] },
				},
				baseElement: host,
				context,
			}
		);
		convsStore.init([
			{ id: "conv-1", title: "First chat", updatedAt: new Date(), projectId: project.id },
			{ id: "loose", title: "Loose chat", updatedAt: new Date() },
		]);
		appNavigation().goto.mockClear();
		await openBranch(host);
		(await vi.waitFor(() => find(host, 'button[aria-haspopup="menu"]'))).click();
		const item = await vi.waitFor(() => {
			const el = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((b) =>
				b.textContent?.includes("Delete")
			);
			if (!el) throw new Error("no delete item yet");
			return el;
		});
		item.click();
		const dialog = await vi.waitFor(() => find(document, '[role="dialog"]'));
		if (keepChats) find(dialog, 'input[type="checkbox"]').click();
		[...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Delete")?.click();
		await vi.waitFor(() => expect(convsStore.list.find((c) => c.id === "loose")).toBeDefined());
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
	}

	it("leaves the chat, which went with its project", async () => {
		await deleteProject("conv-1");
		expect(appNavigation().goto).toHaveBeenCalledWith("/", { refreshAll: true });
	});

	it("stays when the chats are kept", async () => {
		await deleteProject("conv-1", true);
		expect(appNavigation().goto).not.toHaveBeenCalled();
	});

	it("stays on a chat of no project", async () => {
		await deleteProject("loose");
		expect(appNavigation().goto).not.toHaveBeenCalled();
	});
});
