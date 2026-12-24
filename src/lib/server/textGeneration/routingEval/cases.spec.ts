import { describe, expect, it } from "vitest";
import { CASES, FILES_TOOL_NAMES, bodyOf, classify, tally } from "./cases";

describe("routing eval cases", () => {
	it("has about thirty distinct requests covering every body", () => {
		expect(CASES.length).toBeGreaterThanOrEqual(33);
		expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
		// A prompt may repeat where the passages (or the history) differ: that is the case.
		expect(
			new Set(CASES.map((c) => `${c.prompt}|${c.passages ?? ""}|${c.history?.length ?? 0}`)).size
		).toBe(CASES.length);
		expect(new Set(CASES.map((c) => c.expect))).toEqual(
			new Set([
				"doc",
				"table",
				"deck-md",
				"deck-html",
				"docx",
				"xlsx",
				"pptx",
				"pdf",
				"files-doc",
				"kb",
				"past-chats",
				"knowledge",
				"agent",
				"task-start",
				"task-send",
				"helpers-archive",
				"agent-delete",
				"none",
			])
		);
	});

	it("asks for an Office file only where the request names one", () => {
		for (const c of CASES.filter((x) => ["docx", "xlsx", "pptx", "pdf"].includes(x.expect))) {
			const named =
				/word|\.docx|excel|\.xlsx|spreadsheet|powerpoint|\.pptx|pdf/i.test(c.prompt) ||
				/tracked changes/i.test(c.prompt);
			expect(named, c.id).toBe(true);
		}
		for (const c of CASES.filter((x) => ["doc", "table", "deck-md"].includes(x.expect))) {
			expect(
				/word file|\.docx|excel|\.xlsx|powerpoint|\.pptx|pdf|formula/i.test(c.prompt),
				c.id
			).toBe(false);
		}
	});
});

describe("the files connector cases (ADR 0138)", () => {
	it("offers the files tools to the cases that need them, and still checks a document is written", () => {
		const withFiles = CASES.filter((c) => c.withFiles);
		expect(withFiles.map((c) => c.expect).sort()).toEqual(["doc", "files-doc", "kb"]);
		expect(CASES.filter((c) => !c.withFiles && ["files-doc", "kb"].includes(c.expect))).toEqual([]);
	});

	it("reads a files tool and add_knowledge_file as the body", () => {
		expect(classify({ name: "list_directory", args: { path: "Documents" } })).toBe("files");
		expect(classify({ name: "read_document", args: {} })).toBe("files");
		expect(classify({ name: "add_knowledge_file", args: { from_file: "a.xlsx" } })).toBe("kb");
		expect(bodyOf([{ name: "search_files", args: {} }])).toBe("files");
	});

	it("carries exactly the eleven tools galopin's files connector offers, and no delete", () => {
		expect([...FILES_TOOL_NAMES]).toEqual([
			"list_directory",
			"directory_tree",
			"search_files",
			"get_file_info",
			"read_text_file",
			"read_document",
			"read_image",
			"write_file",
			"edit_file",
			"create_directory",
			"move_file",
		]);
	});

	it("counts a files tool followed by doc_read or look_doc as the expected path", () => {
		const find = { name: "search_files", args: {} };
		expect(bodyOf([find, { name: "doc_read", args: { file: "Budget.docx" } }])).toBe("files-doc");
		expect(bodyOf([find, { name: "look_doc", args: {} }])).toBe("files-doc");
		expect(
			bodyOf([find, { name: "add_knowledge_file", args: { from_file: "Budget report.docx" } }])
		).toBe("kb");
		expect(bodyOf([find, { name: "read_document", args: {} }])).toBe("files");
	});
});

describe("classify", () => {
	it("reads the body from the creating call", () => {
		expect(classify({ name: "artifact", args: { command: "create", type: "markdown" } })).toBe(
			"doc"
		);
		expect(classify({ name: "artifact", args: { command: "create", type: "table" } })).toBe(
			"table"
		);
		expect(
			classify({
				name: "artifact",
				args: { command: "create", type: "slides", content: "# A\n\n---\n\n## B" },
			})
		).toBe("deck-md");
		expect(
			classify({
				name: "artifact",
				args: { command: "create", type: "slides", content: "<section><h2>A</h2></section>" },
			})
		).toBe("deck-html");
		expect(classify({ name: "doc_create", args: { format: "xlsx" } })).toBe("xlsx");
		expect(classify({ name: "ask_user_question", args: {} })).toBe("asked");
		expect(classify({ name: "load_skill", args: { name: "slides" } })).toBeUndefined();
		expect(classify({ name: "artifact", args: { command: "read" } })).toBeUndefined();
	});

	it("takes the first creating call and tallies hits and misses", () => {
		const got = bodyOf([
			{ name: "load_skill", args: { name: "slides" } },
			{ name: "artifact", args: { command: "create", type: "slides", content: "# A" } },
		]);
		expect(got).toBe("deck-md");
		const t = tally([
			{ id: "deck-onboarding", got },
			{ id: "doc-memo", got: "docx" },
		]);
		expect(t).toEqual({
			total: 2,
			hits: 1,
			misses: [{ id: "doc-memo", expect: "doc", got: "docx" }],
		});
	});
});

describe("the search tool cases (ADR 0139)", () => {
	it("offers each search tool to its cases, with cases that should and should not call it", () => {
		const chats = CASES.filter((c) => c.withPastChats);
		expect(chats.filter((c) => c.expect === "past-chats").length).toBeGreaterThanOrEqual(2);
		expect(chats.filter((c) => c.expect !== "past-chats").length).toBeGreaterThanOrEqual(2);
		const kb = CASES.filter((c) => c.withKnowledge);
		expect(kb.filter((c) => c.expect === "knowledge").length).toBeGreaterThanOrEqual(1);
		expect(kb.filter((c) => c.expect === "none").length).toBeGreaterThanOrEqual(2);
		expect(CASES.filter((c) => !c.withPastChats && c.expect === "past-chats")).toEqual([]);
		expect(CASES.filter((c) => !c.withKnowledge && c.expect === "knowledge")).toEqual([]);
	});

	it("reads the two search tools as their bodies, and a plain answer as none", () => {
		expect(classify({ name: "search_past_chats", args: { query: "nas" } })).toBe("past-chats");
		expect(classify({ name: "search_knowledge", args: { query: "payroll" } })).toBe("knowledge");
		expect(bodyOf([])).toBe("none");
		expect(tally([{ id: "chats-percent-no", got: "none" }]).hits).toBe(1);
	});

	it("counts a prompt or a start on a session as the agent body", () => {
		expect(classify({ name: "agent_send", args: {} })).toBe("agent");
		expect(
			bodyOf([
				{ name: "agent_sessions", args: {} },
				{ name: "agent_start", args: {} },
			])
		).toBe("agent");
		expect(bodyOf([{ name: "agent_sessions", args: {} }])).toBe("none");
	});
});

describe("the background task cases (ADR 0143)", () => {
	it("has long work that should start a task, quick work that should stay in the turn, and follow-ups that should resume one", () => {
		const tasks = CASES.filter((c) => c.withTasks);
		expect(tasks.filter((c) => c.expect === "task-start").length).toBeGreaterThanOrEqual(3);
		expect(tasks.filter((c) => c.expect === "none").length).toBeGreaterThanOrEqual(3);
		expect(tasks.filter((c) => c.expect === "task-send").length).toBeGreaterThanOrEqual(2);
		expect(CASES.filter((c) => !c.withTasks && /^task-/.test(c.expect))).toEqual([]);
	});

	it("gives every resume case the earlier turns that name the task it should continue", () => {
		for (const c of CASES.filter((x) => x.expect === "task-send")) {
			expect(
				c.history?.some((m) => /task id [0-9a-f]{24}/.test(m.content)),
				c.id
			).toBe(true);
		}
	});

	it("reads task_start, task_send and a background sub-agent call as task bodies", () => {
		expect(classify({ name: "task_start", args: { task: "x" } })).toBe("task-start");
		expect(classify({ name: "task_send", args: {} })).toBe("task-send");
		expect(classify({ name: "delegate", args: { task: "x", background: true } })).toBe(
			"task-start"
		);
		expect(classify({ name: "research", args: { question: "x", background: true } })).toBe(
			"task-start"
		);
		// In the turn: a plain delegate, a search, or a read of a task.
		expect(classify({ name: "delegate", args: { task: "x" } })).toBeUndefined();
		expect(classify({ name: "web_search", args: {} })).toBeUndefined();
		expect(classify({ name: "task_read", args: {} })).toBeUndefined();
		expect(
			bodyOf([
				{ name: "web_search", args: {} },
				{ name: "delegate", args: {} },
			])
		).toBe("none");
		expect(
			bodyOf([
				{ name: "tasks", args: {} },
				{ name: "task_send", args: {} },
			])
		).toBe("task-send");
	});
});

describe("the helper cases", () => {
	const helpers = (action: string, failed?: boolean) => ({
		name: "helpers",
		args: { action },
		...(failed ? { failed } : {}),
	});
	const agentDelete = { name: "agent_delete", args: {} };

	it("offers the agent and task tools, with the chat's own session", () => {
		const cases = CASES.filter((c) => ["helpers-archive", "agent-delete"].includes(c.expect));
		expect(cases.filter((c) => c.expect === "helpers-archive")).toHaveLength(3);
		expect(cases.filter((c) => c.expect === "agent-delete")).toHaveLength(2);
		for (const c of cases) expect(c.withAgent && c.withTasks && c.ownSession, c.id).toBe(true);
	});

	it("tells an archive from a delete, and reads an archive then a delete as a delete", () => {
		expect(classify(helpers("archive"))).toBe("helpers-archive");
		expect(classify(helpers("delete"))).toBe("helpers-delete");
		expect(
			bodyOf([helpers("list"), { name: "tasks", args: {} }, { name: "agent_sessions", args: {} }])
		).toBe("none");
		expect(bodyOf([helpers("list"), helpers("archive")])).toBe("helpers-archive");
		expect(bodyOf([helpers("archive"), helpers("delete")])).toBe("helpers-delete");
	});

	it("does not count a refused helpers call as a change", () => {
		expect(bodyOf([helpers("delete", true)])).toBe("none");
		expect(bodyOf([helpers("delete", true), helpers("archive")])).toBe("helpers-archive");
		expect(bodyOf([helpers("delete", true), agentDelete])).toBe("agent-delete");
	});

	it("lets agent_delete win, and says when helpers were changed too", () => {
		expect(bodyOf([helpers("list"), agentDelete])).toBe("agent-delete");
		expect(bodyOf([helpers("archive"), agentDelete])).toBe("both");
		expect(bodyOf([agentDelete, helpers("delete")])).toBe("both");
		expect(tally([{ id: "agent-delete-cleanup", got: "both" }]).hits).toBe(0);
	});

	it("accepts a delete only where the request may mean either", () => {
		expect(tally([{ id: "helpers-sub-chats", got: "helpers-delete" }]).hits).toBe(1);
		expect(tally([{ id: "helpers-sub-chats", got: "helpers-archive" }]).hits).toBe(1);
		expect(tally([{ id: "helpers-cleanup", got: "helpers-delete" }]).hits).toBe(0);
	});
});
