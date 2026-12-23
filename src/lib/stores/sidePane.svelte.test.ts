import { beforeEach, describe, expect, it } from "vitest";
import { sidePane } from "./sidePane.svelte";

beforeEach(() => sidePane.reset());

describe("sidePane Back", () => {
	it("closes at the top of a view opened from the chat", () => {
		sidePane.openArtifact("a", null);
		expect(sidePane.depth).toBe(0);
		sidePane.back();
		expect(sidePane.open).toBe(false);
	});

	it("takes the view's own step first, then closes", () => {
		sidePane.openFiles();
		const back = () => sidePane.clearViewBack(back);
		sidePane.setViewBack(back);
		expect(sidePane.depth).toBe(1);
		sidePane.back();
		expect(sidePane.open).toBe(true);
		expect(sidePane.depth).toBe(0);
		sidePane.back();
		expect(sidePane.open).toBe(false);
	});

	it("returns from a view opened out of the deliverables list to the list", () => {
		sidePane.openLibrary();
		sidePane.openArtifact("a", null);
		expect(sidePane.depth).toBe(1);
		sidePane.back();
		expect(sidePane.view).toBe("library");
		expect(sidePane.depth).toBe(0);
		sidePane.back();
		expect(sidePane.open).toBe(false);
	});

	it("counts the view's step on top of the list", () => {
		sidePane.openLibrary();
		sidePane.openArtifact("a", null);
		sidePane.setViewBack(() => {});
		expect(sidePane.depth).toBe(2);
	});

	it("forgets where it came from when the pane closes or another view opens", () => {
		sidePane.openLibrary();
		sidePane.openArtifact("a", null);
		sidePane.close();
		sidePane.openArtifact("b", null);
		expect(sidePane.depth).toBe(0);

		sidePane.openLibrary();
		sidePane.openArtifact("a", null);
		sidePane.openFiles();
		expect(sidePane.depth).toBe(0);
	});

	it("keeps the way back to the list while moving between artifacts", () => {
		sidePane.openLibrary();
		sidePane.openArtifact("a", null);
		sidePane.openArtifact("b", null);
		expect(sidePane.depth).toBe(1);
	});

	it("ignores a step cleared by a view that was already replaced", () => {
		const first = () => {};
		const second = () => {};
		sidePane.setViewBack(first);
		sidePane.setViewBack(second);
		sidePane.clearViewBack(first);
		expect(sidePane.viewBack).toBe(second);
	});

	it("is refused by the unsaved-edits guard like any close", () => {
		sidePane.openFiles();
		sidePane.filesLeaveGuard = () => false;
		sidePane.back();
		expect(sidePane.open).toBe(true);
	});
});

describe("sidePane edit guards", () => {
	it("does not auto-open over an editor with unsaved changes, whatever the artifact", () => {
		sidePane.openArtifact("a", 1);
		let asked = 0;
		sidePane.artifactEditGuard = {
			dirty: () => true,
			confirm: () => {
				asked += 1;
				return true;
			},
		};
		sidePane.maybeAutoOpen("a", 2);
		sidePane.maybeAutoOpen("b", 1);
		expect(sidePane.identifier).toBe("a");
		expect(sidePane.version).toBe(1);
		expect(asked).toBe(0);
	});

	it("clears both leave guards on reset", () => {
		sidePane.artifactEditGuard = { dirty: () => true, confirm: () => false };
		sidePane.filesLeaveGuard = () => false;
		sidePane.reset();
		expect(sidePane.artifactEditGuard).toBeNull();
		expect(sidePane.filesLeaveGuard).toBeNull();
	});
});

describe("a followed agent session", () => {
	const session = { deviceId: "d1", workspaceId: "w1", sessionId: "a1", title: "Mine" };
	const fence = { language: "html", content: "<p></p>" } as never;

	it("is the pane's view until closed", () => {
		sidePane.openAgentSession(session);
		expect(sidePane.view).toBe("agentSession");
		expect(sidePane.showsAgentSession("d1", "a1")).toBe(true);
		expect(sidePane.showsAgentSession("d1", "a2")).toBe(false);
		sidePane.back();
		expect(sidePane.open).toBe(false);
		expect(sidePane.showsAgentSession("d1", "a1")).toBe(false);
	});

	it("is not replaced by a pane that opens on its own", () => {
		sidePane.openAgentSession(session);
		sidePane.maybeAutoOpenTasks("conversation", true);
		expect(sidePane.view).toBe("agentSession");
	});

	it("is where a preview opened from its transcript goes back to", () => {
		sidePane.openAgentSession(session);
		sidePane.openPreview(fence);
		expect(sidePane.depth).toBe(1);
		sidePane.back();
		expect(sidePane.view).toBe("agentSession");
		expect(sidePane.showsAgentSession("d1", "a1")).toBe(true);
	});

	it("is forgotten by a reset", () => {
		sidePane.openAgentSession(session);
		sidePane.reset();
		expect(sidePane.agentSession).toBeNull();
	});
});
