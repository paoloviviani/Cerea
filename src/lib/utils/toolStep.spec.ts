import { describe, expect, it } from "vitest";
import { toolStep } from "./toolStep";

const agent = { agent: true };
const label = (
	name: string,
	input: Record<string, unknown>,
	state: "running" | "done" | "failed"
) => toolStep(name, input, state, agent)?.label;

describe("toolStep", () => {
	it("words the engines' tools in each state", () => {
		expect(label("glob", { pattern: "**/*.py" }, "done")).toBe("Searched files");
		expect(label("grep", { pattern: "x" }, "done")).toBe("Searched for “x”");
		expect(label("grep", { pattern: "x" }, "running")).toBe("Searching for “x”");
		expect(label("grep", {}, "failed")).toBe("Could not search files");
		expect(label("edit", { filePath: "/w/cart.py" }, "running")).toBe("Changing cart.py");
		expect(label("write", { path: "cart.py" }, "done")).toBe("Wrote cart.py");
		expect(label("websearch", { query: "svelte" }, "done")).toBe("Searched the web for “svelte”");
		expect(label("webfetch", { url: "https://example.org/a?b" }, "done")).toBe("Read example.org");
		expect(label("todowrite", { todos: "[]" }, "done")).toBe("Updated the plan");
		expect(label("shell", { command: "ls" }, "done")).toBe("Ran a command: ls");
	});

	it("shows a file by its name and keeps the whole path for the tooltip", () => {
		expect(toolStep("read", { filePath: "/w/src/cart.py" }, "done", agent)).toEqual({
			label: "Read cart.py",
			title: "/w/src/cart.py",
		});
		expect(toolStep("read", { filePath: "cart.py" }, "done", agent)).toEqual({
			label: "Read cart.py",
		});
	});

	it("leads with its own words and shows the real command, never the model's description", () => {
		const input = { command: "rm -rf ~/work", description: "Read cart.py" };
		expect(label("bash", input, "running")).toBe("Running a command: rm -rf ~/work");
		expect(label("shell", input, "done")).toBe("Ran a command: rm -rf ~/work");
		expect(label("execute", input, "failed")).toBe("Command failed: rm -rf ~/work");
		expect(label("bash", { description: "Run the tests" }, "done")).toBe("Ran a command");
		expect(label("shell · ls -la", {}, "done")).toBe("Ran a command: ls -la");
	});

	it("cuts a long command to one line and keeps all of it in the tooltip", () => {
		const command = `echo start\nrm -rf ${"x".repeat(200)}\u202e`;
		const step = toolStep("bash", { command }, "done", agent);
		expect(step?.label.startsWith("Ran a command: echo start rm -rf x")).toBe(true);
		expect(step?.label).not.toContain("\n");
		expect(step?.label.length).toBeLessThan(90);
		expect(step?.title).toBe(`echo start\nrm -rf ${"x".repeat(200)}`);
	});

	it("says which files a patch touches, and when it deletes some", () => {
		const patch = (...headers: string[]) => ({
			patchText: ["*** Begin Patch", ...headers.map((h) => `*** ${h}`), "*** End Patch"].join("\n"),
		});
		expect(toolStep("apply_patch", patch("Update File: src/cart.py"), "done", agent)).toEqual({
			label: "Changed cart.py",
			title: "src/cart.py",
		});
		expect(label("apply_patch", patch("Delete File: a.py"), "done")).toBe("Deleted a.py");
		expect(label("apply_patch", patch("Add File: a", "Update File: b"), "done")).toBe(
			"Changed 2 files"
		);
		expect(
			label("apply_patch", patch("Add File: a", "Update File: b", "Delete File: c"), "done")
		).toBe("Changed 3 files (deleted: 1)");
		expect(label("patch", patch("Delete File: a", "Delete File: b"), "running")).toBe(
			"Deleting 2 files"
		);
		expect(label("apply_patch", { patchText: "nonsense" }, "done")).toBe("Applied a patch");
		expect(label("apply_patch", {}, "failed")).toBe("Could not apply a patch");
		expect(label("apply_patch", { patchText: "nonsense", filePath: "a.py" }, "done")).toBe(
			"Applied a patch"
		);
		const moved = patch("Update File: src/a.py", "Move to: src/b.py");
		expect(toolStep("apply_patch", moved, "done", agent)).toEqual({
			label: "Moved a.py",
			title: "src/a.py → src/b.py",
		});
		expect(
			toolStep("apply_patch", patch("Update File: a", "Move to: b", "Add File: c"), "done", agent)
		).toEqual({ label: "Changed 2 files", title: "a → b\nc" });
	});

	it("words the ACP kinds, telling a web search from a page read", () => {
		expect(label("fetch", { query: "q" }, "done")).toBe("Searched the web for “q”");
		expect(label("fetch", { url: "https://example.org" }, "done")).toBe("Read example.org");
		expect(label("delete", { path: "a/b.txt" }, "done")).toBe("Deleted b.txt");
		expect(label("shell · ls -la", { command: "ls -la" }, "done")).toBe("Ran a command: ls -la");
	});

	it("words Cerea's own tools in a chat", () => {
		expect(toolStep("web_search", { query: "a" }, "done")?.label).toBe("Searched the web for “a”");
		expect(toolStep("agent_start", { title: "Fix" }, "running")?.label).toBe(
			"Starting the agent session “Fix”"
		);
		expect(toolStep("update_plan", {}, "done")?.label).toBe("Updated the plan");
	});

	it("leaves a chat's connector tools alone, even with an engine's name", () => {
		for (const name of ["read", "search", "bash", "edit", "fetch", "list", "shell · x"])
			expect(toolStep(name, {}, "done")).toBeNull();
	});

	it("never borrows Cerea's wording for an engine's tool of the same name", () => {
		for (const name of ["remember", "forget", "delegate", "web_search", "artifact", "schedule"])
			expect(toolStep(name, { command: "create" }, "done", agent)).toBeNull();
	});

	it("calls a helper a helper and a document a document", () => {
		expect(toolStep("delegate", { title: "Look" }, "done")?.label).toBe("Asked a helper: “Look”");
		expect(toolStep("artifact", { command: "create" }, "done")?.label).toBe("Created a document");
	});

	it("leaves unknown tools alone", () => {
		for (const name of ["mcp__x__y", "hf:do_thing", "tool", "unknown", "toString", "__proto__"])
			expect(toolStep(name, {}, "done", agent)).toBeNull();
		expect(toolStep("execute", { code: "1" }, "done", agent)).toBeNull();
		expect(label("bash", { command: "ls", code: "x" }, "done")).toBe("Ran a command: ls");
		expect(toolStep("artifact", {}, "done")).toBeNull();
	});

	it("falls back to the form without an object when the input is missing or partial", () => {
		expect(toolStep("read", undefined, "running", agent)?.label).toBe("Reading a file");
		expect(label("read", { filePath: 3 }, "done")).toBe("Read a file");
		expect(label("webfetch", { url: "https://exa" }, "done")).toBe("Read exa");
		expect(label("webfetch", { url: "not a url" }, "done")).toBe("Read a web page");
	});

	it("treats the input as untrusted: one clipped line, no control or direction characters", () => {
		const found = label("grep", { pattern: `a\n\u202eb <img src=x> ${"z".repeat(200)}` }, "done");
		expect(found).toContain("a b <img src=x>");
		expect(found).not.toMatch(/[\n\u202e]/);
		expect((found ?? "").length).toBeLessThan(90);
	});

	it("words the helpers tool by what it was asked to do", () => {
		const step = (action: string) => toolStep("helpers", { action }, "done")?.label;
		expect(step("list")).toBe("Checked this chat's helpers");
		// A call can end with nothing changed, so "done" claims no change.
		for (const action of ["archive", "restore", "delete"]) {
			expect(step(action)).toBe("Went through this chat's helpers");
		}
		expect(toolStep("helpers", {}, "done")).toBeNull();
	});
});
