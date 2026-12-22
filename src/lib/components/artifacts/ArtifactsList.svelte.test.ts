/**
 * The Artifacts list: a row per artifact with its kind, latest version and
 * version count, the chat it came from; links that open the chat with the
 * artifact in the side panel and download the latest version; a name filter;
 * more rows as the end scrolls into view; and the states around it.
 */
import { describe, expect, it, afterEach, vi } from "vitest";

import ArtifactsList from "./ArtifactsList.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

const FILE = {
	kind: "file",
	name: "report.docx",
	identifier: "report.docx",
	type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	version: 3,
	versionCount: 3,
	conversationId: "c1",
	conversationTitle: "Quarterly report",
	at: "2026-11-01T10:00:00Z",
	sha256: "a".repeat(64),
	size: 2048,
};
const TEXT = {
	kind: "artifact",
	name: "Landing page",
	identifier: "landing page",
	type: "html",
	version: 1,
	versionCount: 1,
	conversationId: "c2",
	conversationTitle: "Website",
	at: "2026-10-01T10:00:00Z",
};

const text = () => document.body.textContent ?? "";

function stub(respond: (url: URL) => { data: unknown[]; hasMore?: boolean } | Response) {
	const asked: URL[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input), "http://localhost");
			asked.push(url);
			const result = respond(url);
			return result instanceof Response ? result : Response.json({ hasMore: false, ...result });
		})
	);
	return asked;
}

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("ArtifactsList", () => {
	it("shows name, kind, version, count and source chat, with open and download links", async () => {
		const asked = stub(() => ({ data: [FILE, TEXT] }));
		await renderWithApp(ArtifactsList, { project: "p1" } as never);
		await vi.waitFor(() => expect(text()).toContain("report.docx"));

		expect(asked[0].searchParams.get("project")).toBe("p1");
		expect(text()).toContain("Word");
		expect(text()).toContain("v3");
		expect(text()).toContain("3 versions");
		expect(text()).toContain("1 version");
		expect(text()).toContain("Web app");
		expect(text()).toContain("From Quarterly report");

		const open = document.body.querySelector(
			'a[aria-label="Open report.docx in its chat"]'
		) as HTMLAnchorElement;
		expect(open.getAttribute("href")).toBe("/conversation/c1?artifact=report.docx");
		const download = document.body.querySelector(
			'a[aria-label="Download report.docx"]'
		) as HTMLAnchorElement;
		expect(download.getAttribute("href")).toBe(
			`/conversation/c1/code-execution/output/${"a".repeat(64)}`
		);
		const textOpen = document.body.querySelector(
			'a[aria-label="Open Landing page in its chat"]'
		) as HTMLAnchorElement;
		expect(textOpen.getAttribute("href")).toBe("/conversation/c2?artifact=landing%20page");
		const textDownload = document.body.querySelector(
			'a[aria-label="Download Landing page"]'
		) as HTMLAnchorElement;
		expect(textDownload.getAttribute("href")).toBe(
			"/api/v2/artifacts/download?conversation=c2&identifier=landing%20page"
		);
	});

	it("lists a file an agent showed with its computer and session, opens the session, downloads the copy and deletes older versions", async () => {
		const agentRow = {
			kind: "agent",
			name: "report.html",
			identifier: "out/report.html",
			type: "text/html",
			version: 2,
			versionCount: 2,
			conversationId: "",
			conversationTitle: "",
			at: "2026-12-20T10:00:00Z",
			sha256: "b".repeat(64),
			size: 2048,
			agent: {
				fileId: "f1",
				deviceId: "d1",
				workspaceId: "w1",
				sessionId: "s1",
				machine: "Studio",
				sessionTitle: "Fix the build",
			},
		};
		const asked = stub(() => ({ data: [agentRow] }));
		await renderWithApp(ArtifactsList, { project: "none" } as never);
		await vi.waitFor(() => expect(text()).toContain("report.html"));
		expect(text()).toContain("Agent on Studio: Fix the build");
		expect(text()).toContain("2 versions");
		const open = document.body.querySelector(
			'a[aria-label="Open report.html in its session"]'
		) as HTMLAnchorElement;
		expect(open.getAttribute("href")).toBe("/code?device=d1&ws=w1&agent=s1");
		const download = document.body.querySelector(
			'a[aria-label="Download report.html"]'
		) as HTMLAnchorElement;
		// the copy is Cerea's: it downloads with the computer offline
		expect(download.getAttribute("href")).toBe(`/api/v2/code/artifacts/f1/${"b".repeat(64)}`);

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				asked.push(new URL(String(input), "http://localhost"));
				return Response.json({ deleted: 1, keptShared: 1, kept: ["b".repeat(64)] });
			})
		);
		const menu = document.body.querySelector('button[aria-label*="report.html"]') as HTMLElement;
		menu?.click();
		await vi.waitFor(() =>
			expect(document.body.querySelector('[data-testid="artifacts-delete-older"]')).not.toBeNull()
		);
		(document.body.querySelector('[data-testid="artifacts-delete-older"]') as HTMLElement).click();
		await vi.waitFor(() => expect(text()).toContain("Delete older versions?"));
		const confirm = [...document.body.querySelectorAll("button")].find(
			(b) => b.textContent?.trim() === "Delete"
		) as HTMLElement;
		confirm.click();
		await vi.waitFor(() =>
			expect(asked.some((u) => u.pathname === "/api/v2/code/artifacts/f1/prune")).toBe(true)
		);
		await vi.waitFor(() =>
			expect(document.body.querySelector('[data-testid="artifacts-prune-note"]')).not.toBeNull()
		);
		// A version with an active link is spared, and the note says so, as the chat's does.
		expect(
			document.body.querySelector('[data-testid="artifacts-prune-note"]')?.textContent
		).toContain("kept because they are shared");
	});

	it("marks each row with an icon for its type, decorative because the type is also in words", async () => {
		stub(() => ({ data: [FILE, TEXT] }));
		await renderWithApp(ArtifactsList, { project: "none" });
		await vi.waitFor(() =>
			expect(document.querySelectorAll("[data-testid=artifacts-row]").length).toBe(2)
		);
		const rows = [...document.querySelectorAll("[data-testid=artifacts-row]")];
		const tiles = rows.map((row) => row.querySelector("[data-testid=artifact-type-icon]"));
		for (const tile of tiles) {
			expect(tile?.getAttribute("aria-hidden")).toBe("true");
			expect(tile?.querySelector("svg")).not.toBeNull();
		}
		// a Word file and an html page do not share a glyph
		expect(tiles[0]?.innerHTML).not.toBe(tiles[1]?.innerHTML);
		expect(tiles.map((t) => t?.getAttribute("data-tag"))).toEqual(["DOCX", "HTML"]);
		expect(rows[0].textContent).toContain("Word");
		expect(rows[1].textContent).toContain("HTML");
	});

	it("asks for the chats outside projects with project=none, and says when there are none", async () => {
		const asked = stub(() => ({ data: [] }));
		await renderWithApp(ArtifactsList, { project: "none" } as never);
		await vi.waitFor(() =>
			expect(document.body.querySelector('[data-testid="artifacts-empty"]')).not.toBeNull()
		);
		expect(asked[0].searchParams.get("project")).toBe("none");
		expect(text()).toContain("No artifacts yet");
	});

	it("filters by name on the server, and offers to show all when nothing matches", async () => {
		const asked = stub((url) => ({ data: url.searchParams.get("q") ? [] : [FILE] }));
		await renderWithApp(ArtifactsList, { project: "none" } as never);
		await vi.waitFor(() => expect(text()).toContain("report.docx"));

		const input = document.body.querySelector(
			'[data-testid="artifacts-search"]'
		) as HTMLInputElement;
		input.value = "zzz";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		await vi.waitFor(() =>
			expect(document.body.querySelector('[data-testid="artifacts-no-results"]')).not.toBeNull()
		);
		expect(asked.at(-1)?.searchParams.get("q")).toBe("zzz");
		expect(text()).toContain("No artifacts match");

		const showAll = [...document.body.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Show all artifacts")
		) as HTMLButtonElement;
		showAll.click();
		await vi.waitFor(() => expect(text()).toContain("report.docx"));
	});

	it("loads the next page when the end of the list scrolls into view", async () => {
		const many = Array.from({ length: 30 }, (_, i) => ({
			...FILE,
			name: `file-${i}.csv`,
			identifier: `file-${i}.csv`,
		}));
		const asked = stub((url) =>
			url.searchParams.get("p") === "0"
				? { data: many, hasMore: true }
				: { data: [{ ...FILE, name: "last.csv", identifier: "last.csv" }] }
		);
		await renderWithApp(ArtifactsList, { project: "none" } as never);
		await vi.waitFor(() => expect(text()).toContain("file-29.csv"));
		// The loader sits under the rows; bring it into view as a scroll would.
		(
			document.body.querySelector('[data-testid="artifacts-rows"]')
				?.nextElementSibling as HTMLElement
		).scrollIntoView();
		await vi.waitFor(() => expect(text()).toContain("last.csv"), { timeout: 4000 });
		expect(asked.map((u) => u.searchParams.get("p"))).toContain("1");
		expect(document.body.querySelectorAll('[data-testid="artifacts-row"]')).toHaveLength(31);
	});

	it("shows a failure instead of an empty list", async () => {
		stub(() => new Response("nope", { status: 500 }));
		await renderWithApp(ArtifactsList, { project: "none" } as never);
		await vi.waitFor(() => expect(text()).toContain("Could not load the artifacts"));
		expect(document.body.querySelector('[data-testid="artifacts-empty"]')).toBeNull();
	});
});

describe("ArtifactsList: Delete older versions", () => {
	const click = (el: Element | null) => (el as HTMLElement).click();

	for (const project of ["p1", "none"]) {
		it(`offers it only on rows with older versions (project=${project}), confirms, reports and refreshes the count`, async () => {
			const posts: unknown[] = [];
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
					if (init?.method === "POST") {
						posts.push([String(input), JSON.parse(String(init.body))]);
						return Response.json({ deleted: 2, keptShared: 1, freedFiles: 0, pruned: [] });
					}
					return Response.json({ data: [FILE, TEXT], hasMore: false });
				})
			);
			await renderWithApp(ArtifactsList, { project } as never);
			await vi.waitFor(() => expect(text()).toContain("report.docx"));

			// Only the 3-version row has a menu.
			expect(document.body.querySelectorAll('button[aria-haspopup="menu"]').length).toBe(1);
			click(document.body.querySelector('button[aria-haspopup="menu"]'));
			click(
				await vi.waitFor(() => {
					const item = document.body.querySelector('[data-testid="artifacts-delete-older"]');
					expect(item).not.toBeNull();
					return item;
				})
			);
			await vi.waitFor(() =>
				expect(document.body.querySelector('[data-testid="delete-older-modal"]')).not.toBeNull()
			);
			expect(text()).toContain("2 older versions");
			click(document.body.querySelector('[data-testid="delete-older-confirm"]'));

			await vi.waitFor(() =>
				expect(
					document.body.querySelector('[data-testid="artifacts-prune-note"]')?.textContent
				).toContain("2 versions deleted; 1 kept because they are shared.")
			);
			expect(posts).toEqual([
				["/api/v2/artifacts/versions", { conversationId: "c1", identifier: "report.docx" }],
			]);
			expect(text()).toContain("2 versions");
			await vi.waitFor(() =>
				expect(document.body.querySelector('[data-testid="delete-older-modal"]')).toBeNull()
			);
		});
	}

	it("says so when it fails", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) =>
				init?.method === "POST"
					? new Response("no", { status: 500 })
					: Response.json({ data: [FILE], hasMore: false })
			)
		);
		await renderWithApp(ArtifactsList, { project: "p1" } as never);
		await vi.waitFor(() => expect(text()).toContain("report.docx"));
		click(document.body.querySelector('button[aria-haspopup="menu"]'));
		await vi.waitFor(() =>
			click(document.body.querySelector('[data-testid="artifacts-delete-older"]'))
		);
		await vi.waitFor(() =>
			click(document.body.querySelector('[data-testid="delete-older-confirm"]'))
		);
		await vi.waitFor(() => expect(text()).toContain("Could not delete the older versions."));
		expect(text()).toContain("3 versions");
	});
});
