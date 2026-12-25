import ArtifactPanel from "./ArtifactPanel.svelte";
import { renderWithApp, unmountRendered } from "../__tests__/renderWithApp";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { page as browserPage, userEvent } from "vitest/browser";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { collectArtifacts, type ArtifactRegistry } from "#lib/utils/artifacts.ts";
import type { FileArtifactRegistry } from "#lib/utils/fileArtifacts.ts";

// An editing session saves onto the version and branch it opened on, however the pane changes
// under it (Try again, the branch arrows).

const sent: Record<string, unknown>[] = [];
const asked: string[] = [];

beforeEach(async () => {
	sidePane.reset();
	sent.length = 0;
	asked.length = 0;
	await browserPage.viewport(1280, 800);
	const realFetch = globalThis.fetch;
	vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
		if (!String(url).includes("/documents/")) return realFetch(url, init);
		if (String(url).includes("/export?")) {
			asked.push(String(url));
			return new Response("file");
		}
		const body = JSON.parse(String(init?.body));
		if (body.action || !String(url).endsWith("/versions")) return Response.json({ locked: false });
		sent.push(body);
		return Response.json({
			version: 2,
			unchanged: false,
			edit: {
				id: "e1",
				identifier: body.identifier,
				content: body.content,
				createdAt: "2026-01-02T03:04:05.000Z",
			},
		});
	});
});

afterEach(async () => {
	await unmountRendered();
	vi.unstubAllGlobals();
	sidePane.reset();
});

const files: FileArtifactRegistry = { artifacts: new Map() };
const pageOverrides = {
	route: { id: "/conversation/[id]" },
	params: { id: "conv123456" },
	data: {},
};

/** The registry of one branch: each content is one answer's version of the artifact. */
function branch(type: string, answers: [string, string][]): ArtifactRegistry {
	return collectArtifacts(
		answers.map(([id, content]) => ({
			id,
			from: "assistant" as const,
			content: `<artifact identifier="doc" type="${type}" title="Doc">\n${content}\n</artifact>`,
		}))
	);
}

function props(registry: ArtifactRegistry, leafId: string) {
	return {
		registry,
		fileRegistry: files,
		items: [],
		loading: false,
		drafts: [],
		canPersistFiles: true,
		leafId,
	};
}

async function mount(registry: ArtifactRegistry, leafId: string) {
	sidePane.openArtifact("doc");
	return renderWithApp(ArtifactPanel, props(registry, leafId), { page: pageOverrides });
}

describe("an editing session keeps what it opened on", () => {
	it("in the document editor", async () => {
		const screen = await mount(branch("markdown", [["a", "# Old branch"]]), "leaf-a");
		await screen.getByTestId("artifact-edit-button").click();
		await vi.waitFor(
			() =>
				expect(screen.getByTestId("artifact-editor").element().getAttribute("data-state")).toBe(
					"ready"
				),
			{ timeout: 15_000 }
		);
		const text = screen.baseElement.querySelector<HTMLElement>(".ProseMirror");
		if (!text) throw new Error("no editor");
		await userEvent.click(text);
		await userEvent.keyboard("{End} typed");

		// Another branch is shown: two versions, another answer, another leaf.
		await screen.rerender(
			props(
				branch("markdown", [
					["b1", "# New branch"],
					["b2", "# New branch, again"],
				]),
				"leaf-b"
			)
		);
		await screen.getByTestId("artifact-editor-done").click();

		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0]).toMatchObject({ messageId: "a", leafId: "leaf-a", baseVersion: 1 });
		expect(sent[0].content).toContain("Old branch");
	});

	it("in the table grid", async () => {
		const screen = await mount(branch("table", [["a", "h,i\n1,2"]]), "leaf-a");
		await screen.getByTestId("table-edit").click();
		await screen.getByRole("textbox").nth(2).fill("9");

		await screen.rerender(
			props(
				branch("table", [
					["b1", "h,i\n5,6"],
					["b2", "h,i\n7,8"],
				]),
				"leaf-b"
			)
		);
		await screen.getByTestId("table-edit-done").click();

		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0]).toMatchObject({ messageId: "a", leafId: "leaf-a", baseVersion: 1 });
		expect(sent[0].content).toContain("9");
	});
});

describe("a hand edit that counts from further down the branch", () => {
	it("is exported by that message", async () => {
		const registry = collectArtifacts([
			{
				id: "h",
				from: "assistant" as const,
				content: '<artifact identifier="doc" type="markdown" title="Doc"># One</artifact>',
				artifactEdits: [
					{ id: "e", identifier: "doc", content: "# Two", branchId: "q", at: new Date() },
				],
			},
			{ id: "q", from: "user" as const, content: "Thanks" },
		]);
		const screen = await mount(registry, "q");
		await screen.getByTestId("export-button").click();
		await screen.getByTestId("export-docx").click();
		await vi.waitFor(() => expect(asked).toHaveLength(1));
		expect(new URL(asked[0], location.origin).searchParams.get("messageId")).toBe("q");
	});
});
