import { describe, expect, it } from "vitest";

import { agentEditCheck, agentEditKindFor } from "./agentEdit.ts";
import { fileSaveBlock } from "./codeFiles.ts";
import type { AgentArtifact } from "./agentArtifactsApi.ts";

const version = (over: Record<string, unknown> = {}) => ({
	id: "v1",
	callIds: [],
	files: [],
	sha256: "a".repeat(64),
	size: 5,
	type: "text/markdown",
	author: "agent" as const,
	createdAt: "2026-12-21T10:00:00Z",
	revision: "r1",
	changedSinceShown: false,
	...over,
});
const copy = (path: string, ...versions: ReturnType<typeof version>[]): AgentArtifact => ({
	id: "f1",
	path,
	versions: versions.length ? versions : [version()],
});
const ask = (over: Partial<Parameters<typeof agentEditKindFor>[0]> = {}) =>
	agentEditKindFor({
		path: "notes.md",
		versionNumber: 1,
		copy: copy("notes.md"),
		listed: 1,
		writable: true,
		text: { text: "# Plan\n" },
		...over,
	});
const askTable = (text: string | undefined, over: Record<string, unknown> = {}) =>
	agentEditCheck({
		path: "data/t.csv",
		versionNumber: 1,
		copy: copy("data/t.csv"),
		listed: 1,
		writable: true,
		text: text === undefined ? undefined : { text },
		...over,
	});

describe("when Edit is offered for a file an agent showed (ADR 0150 item 4)", () => {
	it("offers the kinds the chat edits by hand: a document and a table, by the path", () => {
		expect(ask()).toBe("markdown");
		expect(
			ask({ path: "data/t.csv", copy: copy("data/t.csv"), text: { text: "a,b\n1,2\n" } })
		).toBe("csv");
		expect(ask({ path: "page.html", copy: copy("page.html") })).toBeNull();
		expect(ask({ path: "main.py", copy: copy("main.py") })).toBeNull();
		expect(ask({ path: "deck.pptx", copy: copy("deck.pptx") })).toBeNull();
	});

	it("is not offered where writing files is not allowed", () => {
		expect(ask({ writable: false })).toBeNull();
	});

	it("follows the same gates as the explorer's editor: deployment, galopin, the machine's policy", () => {
		const device = (fileWrite: boolean, allowed: "allowed" | "denied") => ({
			machine: { capabilities: { fileWrite } },
			policy: { fileWrite: allowed },
		});
		const writable = (deployment: boolean, d: ReturnType<typeof device>) =>
			fileSaveBlock(deployment, d) === null;
		expect(ask({ writable: writable(true, device(true, "allowed")) })).toBe("markdown");
		expect(ask({ writable: writable(false, device(true, "allowed")) })).toBeNull();
		expect(ask({ writable: writable(true, device(false, "allowed")) })).toBeNull();
		expect(ask({ writable: writable(true, device(true, "denied")) })).toBeNull();
	});

	it("edits only the newest copy, and only when nothing follows it", () => {
		const two = copy("notes.md", version(), version({ sha256: "b".repeat(64), revision: "r2" }));
		expect(ask({ copy: two, versionNumber: 1, listed: 2 })).toBeNull();
		expect(ask({ copy: two, versionNumber: 2, listed: 2 })).toBe("markdown");
		// the computer's current file listed after the copies has no copy to guard a write
		expect(ask({ copy: two, versionNumber: 2, listed: 3 })).toBeNull();
		expect(ask({ copy: two, versionNumber: 3, listed: 3 })).toBeNull();
	});

	it("is not offered without a copy, or a copy with no revision to guard the write", () => {
		expect(ask({ copy: undefined })).toBeNull();
		expect(ask({ copy: copy("notes.md", version({ revision: undefined })) })).toBeNull();
	});

	it("offers the user's own newest version for another edit", () => {
		const mine = copy("notes.md", version(), version({ author: "user", revision: "r2" }));
		expect(ask({ copy: mine, versionNumber: 2, listed: 2 })).toBe("markdown");
	});

	it("is not offered before the copy's text is read, or for a text that is not valid UTF-8", () => {
		expect(ask({ text: undefined })).toBeNull();
		expect(ask({ text: { text: "Jos\ufffd", lossy: true } })).toBeNull();
		expect(ask({ text: { text: "", failed: true } })).toBeNull();
	});
});

describe("a Markdown file that mixes line endings is not edited", () => {
	it("offers Edit for uniform CRLF or LF, nothing for a mix or a bare CR", () => {
		expect(ask({ text: { text: "# a\r\nb\r\n" } })).toBe("markdown");
		expect(ask({ text: { text: "# a\nb\n" } })).toBe("markdown");
		expect(ask({ text: { text: "# a\r\nb\nc\r\n" } })).toBeNull();
		expect(ask({ text: { text: "# a\rb\r" } })).toBeNull();
	});
});

describe("a table is edited only when the grid writes it back unchanged", () => {
	it("offers a plain comma file, with CRLF or without a last newline", () => {
		expect(askTable("a,b\n1,2\n").kind).toBe("csv");
		expect(askTable("a,b\r\n1,2\r\n").kind).toBe("csv");
		expect(askTable("a,b\n1,2").kind).toBe("csv");
		expect(askTable('a,b\n"x, y","say ""hi"""\n').kind).toBe("csv");
	});

	it("offers nothing, and says why, for a semicolon file, ragged rows or padded cells", () => {
		for (const text of [
			"a;b\n1;2\n",
			"a;b\n1,5;2\n",
			"a\tb\n1\t2\n",
			"a,b\n1\n",
			"a,b\n1,2,3\n",
			"a, b\n1, 2\n",
			"a,b\n\n1,2\n",
		])
			expect(askTable(text), JSON.stringify(text)).toEqual({ kind: null, note: "csv" });
	});

	it("says nothing about a table that is not offered for another reason", () => {
		expect(askTable("a;b\n", { writable: false })).toEqual({ kind: null, note: null });
		expect(askTable(undefined)).toEqual({ kind: null, note: null });
	});
});
