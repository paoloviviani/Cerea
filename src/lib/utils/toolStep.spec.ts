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
		expect(label("shell", { command: "ls" }, "done")).toBe("Ran a command");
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

	it("uses the engine's own description of a command", () => {
		expect(label("bash", { description: "Run the tests" }, "running")).toBe("Run the tests");
		expect(label("execute", { description: "Run the tests" }, "failed")).toBe(
			"Command failed: Run the tests"
		);
	});

	it("words the ACP kinds, telling a web search from a page read", () => {
		expect(label("fetch", { query: "q" }, "done")).toBe("Searched the web for “q”");
		expect(label("fetch", { url: "https://example.org" }, "done")).toBe("Read example.org");
		expect(label("delete", { path: "a/b.txt" }, "done")).toBe("Deleted b.txt");
		expect(label("shell · ls -la", { command: "ls -la" }, "done")).toBe("Ran a command");
	});

	it("words Cerea's own tools anywhere", () => {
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

	it("leaves unknown tools alone", () => {
		for (const name of ["mcp__x__y", "hf:do_thing", "tool", "unknown", "toString", "__proto__"])
			expect(toolStep(name, {}, "done", agent)).toBeNull();
		expect(toolStep("execute", { code: "1" }, "done", agent)).toBeNull();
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
});
