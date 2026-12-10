/**
 * Native documents, the user's own edit (C282): a card on the user's side of the chat, cards that
 * open the latest version, the assistant's card saying a newer version exists, and the pane's
 * link from an older version to the current one.
 */
import ArtifactEditCard from "./ArtifactEditCard.svelte";
import ArtifactCard from "./ArtifactCard.svelte";
import ArtifactPanel from "./ArtifactPanel.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page as browserPage } from "@vitest/browser/context";
import { sidePane } from "$lib/stores/sidePane.svelte";
import { collectArtifacts, type ArtifactRegistry } from "$lib/utils/artifacts";
import type { ArtifactEdit } from "$lib/types/Message";
import type { FileArtifactRegistry } from "$lib/utils/fileArtifacts";

const emptyFiles: FileArtifactRegistry = { artifacts: new Map() };
const pageOverrides = {
	route: { id: "/conversation/[id]" },
	params: { id: "conv123456" },
	data: {},
};

beforeEach(async () => {
	sidePane.reset();
	await browserPage.viewport(1280, 800);
});
afterEach(() => {
	vi.unstubAllGlobals();
	sidePane.reset();
});

const tag = (type: string, body: string) =>
	`<artifact identifier="notes" type="${type}" title="Meeting notes">${body}</artifact>`;
const edit: ArtifactEdit = {
	id: "e1",
	identifier: "notes",
	content: "# one, edited",
	session: "s1",
	at: new Date("2026-12-09T10:05:00Z"),
};

function registryOf(type = "markdown", pruned?: Set<string>): ArtifactRegistry {
	return collectArtifacts(
		[
			{
				id: "m1",
				from: "assistant" as const,
				content: tag(type, type === "table" ? "a,b\n1,2" : "# one"),
				artifactEdits: [edit],
			},
		],
		undefined,
		pruned
	);
}
const context = (registry: ArtifactRegistry) => ({
	artifacts: { registry, fileRegistry: emptyFiles, panel: sidePane, requestFix: undefined },
});

function modelCard(registry: ArtifactRegistry, type = "markdown") {
	return renderWithApp(
		ArtifactCard,
		{
			op: {
				kind: "create",
				identifier: "notes",
				type: type as never,
				title: "Meeting notes",
				content: "",
				closed: true,
			},
			messageId: "m1",
			opIndex: 0,
		},
		context(registry)
	);
}

describe("the user's edit as a card", () => {
	it("says what was edited and which version it made", async () => {
		const screen = renderWithApp(
			ArtifactEditCard,
			{ messageId: "m1", edit },
			context(registryOf())
		);
		await expect.element(screen.getByText("Meeting notes")).toBeVisible();
		await expect.element(screen.getByText("You edited · v2")).toBeVisible();
	});

	it("opens the latest version", async () => {
		sidePane.openArtifact("notes", 1);
		const screen = renderWithApp(
			ArtifactEditCard,
			{ messageId: "m1", edit },
			context(registryOf())
		);
		await screen.getByTestId("artifact-edit-card").click();
		expect(sidePane.open).toBe(true);
		expect(sidePane.identifier).toBe("notes");
		expect(sidePane.version).toBeNull();
	});

	it("is a table's too", async () => {
		const screen = renderWithApp(
			ArtifactEditCard,
			{ messageId: "m1", edit },
			context(registryOf("table"))
		);
		await expect.element(screen.getByText("You edited · v2")).toBeVisible();
	});

	it("says when the version was deleted and links to the current one", async () => {
		const screen = renderWithApp(
			ArtifactEditCard,
			{ messageId: "m1", edit },
			context(registryOf("markdown", new Set(["m1:edit:e1"])))
		);
		await expect.element(screen.getByText("This version was deleted")).toBeVisible();
		await screen.getByRole("button", { name: "Open the current version" }).click();
		expect(sidePane.identifier).toBe("notes");
		expect(sidePane.version).toBeNull();
	});

	it("shows nothing for an edit that made no version", async () => {
		const screen = renderWithApp(
			ArtifactEditCard,
			{ messageId: "m1", edit: { ...edit, id: "other" } },
			context(registryOf())
		);
		expect(screen.getByTestId("artifact-edit-card").query()).toBeNull();
	});
});

describe("the assistant's card", () => {
	it("says a newer version exists and opens the latest, not its own", async () => {
		const screen = modelCard(registryOf());
		await expect.element(screen.getByTestId("artifact-card-newer")).toBeVisible();
		await screen.getByRole("button", { name: /Open file: Meeting notes/ }).click();
		expect(sidePane.identifier).toBe("notes");
		expect(sidePane.version).toBeNull();
	});

	it("a table's card does the same", async () => {
		const screen = modelCard(registryOf("table"), "table");
		await expect.element(screen.getByTestId("artifact-card-newer")).toBeVisible();
		await screen.getByRole("button", { name: /Open file: Meeting notes/ }).click();
		expect(sidePane.version).toBeNull();
	});

	it("has no badge while it is the latest", async () => {
		const registry = collectArtifacts([
			{ id: "m1", from: "assistant" as const, content: tag("markdown", "# one") },
		]);
		const screen = modelCard(registry);
		expect(screen.getByTestId("artifact-card-newer").query()).toBeNull();
	});

	it("a card of any other kind still opens its own version", async () => {
		const registry = collectArtifacts([
			{ id: "m1", from: "assistant" as const, content: tag("html", "<p>one</p>") },
			{ id: "m2", from: "assistant" as const, content: tag("html", "<p>two</p>") },
		]);
		const screen = modelCard(registry, "html");
		expect(screen.getByTestId("artifact-card-newer").query()).toBeNull();
		await screen.getByRole("button", { name: /Open file: Meeting notes/ }).click();
		expect(sidePane.version).toBe(1);
	});
});

describe("the pane", () => {
	function panel(registry: ArtifactRegistry) {
		return renderWithApp(
			ArtifactPanel,
			{
				registry,
				fileRegistry: emptyFiles,
				items: [],
				loading: false,
				drafts: [],
				canPersistFiles: true,
			},
			{ page: pageOverrides }
		);
	}

	it("opens the latest version editable", async () => {
		sidePane.openArtifact("notes");
		const screen = panel(registryOf());
		await expect.element(screen.getByTestId("artifact-edit-button")).toBeVisible();
		expect(screen.getByTestId("newer-version-note").query()).toBeNull();
	});

	it("an older version is read-only and links to the newer one", async () => {
		sidePane.openArtifact("notes", 1);
		const screen = panel(registryOf());
		await expect.element(screen.getByTestId("newer-version-note")).toBeVisible();
		await expect.element(screen.getByText("A newer version exists.")).toBeVisible();
		expect(screen.getByTestId("artifact-edit-button").query()).toBeNull();
		await screen.getByTestId("open-newer-version").click();
		expect(sidePane.version).toBeNull();
		await expect.element(screen.getByTestId("artifact-edit-button")).toBeVisible();
		expect(screen.getByTestId("newer-version-note").query()).toBeNull();
	});

	it("says it for a table too", async () => {
		sidePane.openArtifact("notes", 1);
		const screen = panel(registryOf("table"));
		await expect.element(screen.getByTestId("newer-version-note")).toBeVisible();
	});
});
