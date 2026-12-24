/* eslint-disable @typescript-eslint/no-non-null-assertion -- assertions on values the test just created */
import ArtifactPanel from "./ArtifactPanel.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { page as browserPage } from "vitest/browser";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import type { ArtifactRegistry, ArtifactVersion } from "#lib/utils/artifacts.ts";
import type { FileArtifactRegistry } from "#lib/utils/fileArtifacts.ts";
import { AgentEditRefused, type AgentEditHooks } from "#lib/utils/agentEdit.ts";

// A file an agent showed, edited by the chat's own editors and written back to the computer
// (ADR 0150 item 4). The panel is mounted as the agent view mounts it: the code page, no chat.

beforeEach(async () => {
	sidePane.reset();
	await browserPage.viewport(1280, 800);
});
afterEach(() => {
	vi.restoreAllMocks();
	sidePane.reset();
});

const emptyFiles: FileArtifactRegistry = { artifacts: new Map() };

function shown(
	type: "markdown" | "table",
	content: string,
	over: Partial<ArtifactVersion> = {}
): ArtifactRegistry {
	const v: ArtifactVersion = {
		identifier: "show:notes",
		type,
		title: "notes",
		content,
		complete: true,
		op: "create",
		version: 1,
		messageId: "presented:c1",
		agentOn: "Studio",
		presented: { path: "notes" },
		...over,
	};
	return {
		artifacts: new Map([[v.identifier, { identifier: v.identifier, versions: [v] }]]),
		byMessageOp: new Map(),
		streaming: undefined,
	};
}

function hooks(over: Partial<AgentEditHooks> = {}): AgentEditHooks {
	return {
		canEdit: () => "csv",
		editNote: () => null,
		baseVersion: () => "sha-v1",
		// the digest the next save of the session is based on: the one the write made
		save: vi.fn(async () => "sha-saved"),
		reload: vi.fn(async () => undefined),
		...over,
	};
}

function mount(registry: ArtifactRegistry, agentEdit?: AgentEditHooks) {
	sidePane.openArtifact("show:notes");
	return renderWithApp(
		ArtifactPanel,
		{ registry, fileRegistry: emptyFiles, items: [], agentEdit },
		// The code page: no conversation in the route.
		{ page: { route: { id: "/code" }, params: {}, data: {} } }
	);
}

describe("Edit on a file an agent showed", () => {
	it("is offered on a table only where the hooks say so", async () => {
		const on = await mount(shown("table", "a,b\n1,2\n"), hooks());
		await expect.element(on.getByTestId("table-edit")).toBeVisible();
		await on.unmount();
		const off = await mount(shown("table", "a,b\n1,2\n"), hooks({ canEdit: () => null }));
		await vi.waitFor(() => expect(off.getByTestId("table-edit").query()).toBeNull());
		await off.unmount();
		const none = await mount(shown("table", "a,b\n1,2\n"));
		await vi.waitFor(() => expect(none.getByTestId("table-edit").query()).toBeNull());
	});

	it("is offered on a document where the hooks say so, and the chat's editor opens in the panel", async () => {
		const screen = await mount(shown("markdown", "# Plan\n"), hooks({ canEdit: () => "markdown" }));
		await expect.element(screen.getByTestId("artifact-edit-button")).toBeVisible();
		await screen.getByTestId("artifact-edit-button").click();
		await expect.element(screen.getByTestId("artifact-editor")).toBeVisible();
		await vi.waitFor(
			() =>
				expect(screen.getByTestId("artifact-editor").element().getAttribute("data-state")).toBe(
					"ready"
				),
			{ timeout: 15_000 }
		);
	});

	it("is not offered on a document when the hooks do not take it (no Edit button)", async () => {
		const screen = await mount(shown("markdown", "# Plan\n"), hooks({ canEdit: () => null }));
		await vi.waitFor(() => expect(screen.getByTestId("artifact-edit-button").query()).toBeNull());
	});

	it("saves the table through the hooks, one session for the editing", async () => {
		const agent = hooks();
		const screen = await mount(shown("table", "a,b\n1,2\n"), agent);
		await screen.getByTestId("table-edit").click();
		const cell = screen.getByRole("textbox").nth(2);
		await cell.fill("9");
		await screen.getByTestId("table-edit-done").click();
		await vi.waitFor(() => expect(agent.save).toHaveBeenCalledTimes(1));
		const [identifier, content, session] = vi.mocked(agent.save).mock.calls[0];
		expect(identifier).toBe("show:notes");
		expect(content).toContain("9");
		expect(session).toBeTruthy();
		expect(screen.getByTestId("agent-edit-failed").query()).toBeNull();
	});

	it("shows a conflict as one, keeps the edit open, and offers the current file", async () => {
		const agent = hooks({
			save: vi.fn(async () => {
				throw new AgentEditRefused("conflict");
			}),
		});
		const screen = await mount(shown("table", "a,b\n1,2\n"), agent);
		await screen.getByTestId("table-edit").click();
		await screen.getByRole("textbox").nth(2).fill("9");
		await screen.getByTestId("table-edit-done").click();
		const banner = screen.getByTestId("agent-edit-failed");
		await expect.element(banner).toBeVisible();
		expect(banner.element().getAttribute("data-reason")).toBe("conflict");
		expect(banner.element().textContent).toContain("changed on the computer");
		// the edit stays open with what the user typed: nothing was overwritten, nothing is lost
		await expect.element(screen.getByTestId("table-edit-done")).toBeVisible();
		// dropping the draft is asked first; the user says yes
		const ask = vi.spyOn(window, "confirm").mockReturnValue(true);
		await screen.getByTestId("agent-edit-reload").click();
		expect(ask).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(agent.reload).toHaveBeenCalledWith("show:notes"));
		await vi.waitFor(() => expect(screen.getByTestId("agent-edit-failed").query()).toBeNull());
	});

	it("says plainly that the computer is offline, with no way to queue the save", async () => {
		const agent = hooks({
			save: vi.fn(async () => {
				throw new AgentEditRefused("offline");
			}),
		});
		const screen = await mount(shown("table", "a,b\n1,2\n"), agent);
		await screen.getByTestId("table-edit").click();
		await screen.getByRole("textbox").nth(2).fill("9");
		await screen.getByTestId("table-edit-done").click();
		const banner = screen.getByTestId("agent-edit-failed");
		await expect.element(banner).toBeVisible();
		expect(banner.element().textContent).toContain("offline");
		expect(screen.getByTestId("agent-edit-reload").query()).toBeNull();
	});

	it("labels the user's own version as theirs", async () => {
		const screen = await mount({
			artifacts: new Map([
				[
					"show:notes",
					{
						identifier: "show:notes",
						versions: [
							{
								identifier: "show:notes",
								type: "table",
								title: "notes",
								content: "a\n1\n",
								complete: true,
								op: "create",
								version: 1,
								messageId: "presented:c1",
								agentOn: "Studio",
							},
							{
								identifier: "show:notes",
								type: "table",
								title: "notes",
								content: "a\n2\n",
								complete: true,
								op: "create",
								version: 2,
								messageId: "presented:c1",
								author: "user",
							},
						],
					},
				],
			]),
			byMessageOp: new Map(),
			streaming: undefined,
		});
		await expect.element(screen.getByTestId("version-author")).toHaveTextContent("Your edits");
	});

	it("guards every save by the copy the editor opened on: a newer copy is a conflict, nothing is written", async () => {
		// the copy that is newest changes while the user types (the agent showed the file again)
		let newest = "sha-v1";
		const written: string[] = [];
		const agent = hooks({
			baseVersion: () => newest,
			save: vi.fn(async (_id, _content, _session, base) => {
				if (base !== newest) throw new AgentEditRefused("conflict");
				written.push(base);
				return "sha-saved";
			}),
		});
		const screen = await mount(shown("table", "a,b\n1,2\n"), agent);
		await screen.getByTestId("table-edit").click();
		newest = "sha-v2";
		await screen.getByRole("textbox").nth(2).fill("9");
		await screen.getByTestId("table-edit-done").click();
		await vi.waitFor(() => expect(agent.save).toHaveBeenCalledTimes(1));
		expect(vi.mocked(agent.save).mock.calls[0][3]).toBe("sha-v1");
		const banner = screen.getByTestId("agent-edit-failed");
		await expect.element(banner).toBeVisible();
		expect(banner.element().getAttribute("data-reason")).toBe("conflict");
		expect(written).toEqual([]);
		// the draft is still there
		await expect.element(screen.getByTestId("table-edit-done")).toBeVisible();
	});

	it("explains a table the grid cannot write back unchanged, and offers no Edit", async () => {
		const screen = await mount(
			shown("table", "a;b\n1;2\n"),
			hooks({ canEdit: () => null, editNote: () => "csv" })
		);
		await expect.element(screen.getByTestId("agent-edit-note")).toBeVisible();
		expect(screen.getByTestId("table-edit").query()).toBeNull();
	});

	it("says a save that landed on the computer but was not recorded, and offers the current file", async () => {
		const agent = hooks({
			save: vi.fn(async () => {
				throw new AgentEditRefused("not_recorded");
			}),
		});
		const screen = await mount(shown("table", "a,b\n1,2\n"), agent);
		await screen.getByTestId("table-edit").click();
		await screen.getByRole("textbox").nth(2).fill("9");
		await screen.getByTestId("table-edit-done").click();
		const banner = screen.getByTestId("agent-edit-failed");
		await expect.element(banner).toBeVisible();
		expect(banner.element().getAttribute("data-reason")).toBe("not_recorded");
		expect(banner.element().textContent).toContain("could not record");
		await expect.element(screen.getByTestId("agent-edit-reload")).toBeVisible();
	});

	describe("unsaved changes are never dropped without asking", () => {
		async function dirtyGrid(agent = hooks()) {
			const screen = await mount(shown("table", "a,b\n1,2\n"), agent);
			await screen.getByTestId("table-edit").click();
			await screen.getByRole("textbox").nth(2).fill("9");
			return screen;
		}

		it("asks before another artifact is shown, and stays on the file when the answer is no", async () => {
			const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
			await dirtyGrid();
			sidePane.openArtifact("show:other");
			expect(ask).toHaveBeenCalledTimes(1);
			expect(sidePane.identifier).toBe("show:notes");
			ask.mockReturnValue(true);
			sidePane.openArtifact("show:other");
			expect(sidePane.identifier).toBe("show:other");
		});

		it("asks before the pane is closed, and does not ask when nothing was typed", async () => {
			const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
			const screen = await mount(shown("table", "a,b\n1,2\n"), hooks());
			await screen.getByTestId("table-edit").click();
			sidePane.close();
			expect(ask).not.toHaveBeenCalled();
			expect(sidePane.open).toBe(false);
		});

		it("does not let the pane's own auto-open switch away from an editor with changes", async () => {
			const ask = vi.spyOn(window, "confirm").mockReturnValue(true);
			await dirtyGrid();
			sidePane.maybeAutoOpen("show:new", 1);
			expect(sidePane.identifier).toBe("show:notes");
			expect(ask).not.toHaveBeenCalled();
		});

		it("asks before 'Show current file' drops the draft", async () => {
			const agent = hooks({
				save: vi.fn(async () => {
					throw new AgentEditRefused("conflict");
				}),
			});
			const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
			const screen = await dirtyGrid(agent);
			await screen.getByTestId("table-edit-done").click();
			await screen.getByTestId("agent-edit-reload").click();
			expect(ask).toHaveBeenCalledTimes(1);
			expect(agent.reload).not.toHaveBeenCalled();
			ask.mockReturnValue(true);
			await screen.getByTestId("agent-edit-reload").click();
			await vi.waitFor(() => expect(agent.reload).toHaveBeenCalledWith("show:notes"));
		});

		it("makes the page ask before it unloads with unsaved cells", async () => {
			await dirtyGrid();
			const event = new Event("beforeunload", { cancelable: true });
			window.dispatchEvent(event);
			expect(event.defaultPrevented).toBe(true);
		});

		it("does not make the page ask when nothing was changed", async () => {
			const screen = await mount(shown("table", "a,b\n1,2\n"), hooks());
			await screen.getByTestId("table-edit").click();
			const event = new Event("beforeunload", { cancelable: true });
			window.dispatchEvent(event);
			expect(event.defaultPrevented).toBe(false);
		});
	});
});
