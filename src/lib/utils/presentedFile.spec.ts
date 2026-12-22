/* eslint-disable @typescript-eslint/no-non-null-assertion -- assertions on values the test just built */
import { describe, it, expect } from "vitest";
import {
	normalizePresented,
	presentedFilesOf,
	presentedCodeLanguage,
	presentedKindOfPath,
	presentedOfToolUpdates,
	resolvePresentedKind,
	PRESENTED_TEXT_MAX,
} from "./presentedFile";
import { artifactKindOfPresented } from "./presentedFile";
import { buildPresentedRegistry, presentedCardKey } from "./presentedArtifacts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";

const good = {
	path: "out/report.html",
	kind: "html",
	title: "  Report ",
	note: "n",
	mime: "text/html",
	size: 10,
	revision: "r1",
};

describe("normalizePresented", () => {
	it("keeps a well-formed record and trims the words", () => {
		expect(normalizePresented(good, "c1")).toMatchObject({
			callId: "c1",
			path: "out/report.html",
			kind: "html",
			title: "Report",
			size: 10,
			revision: "r1",
		});
	});

	it("drops anything a machine could use to point outside the workspace or confuse a card", () => {
		for (const bad of [
			null,
			"x",
			{ ...good, path: "" },
			{ ...good, path: "/etc/passwd" },
			{ ...good, path: "../x.html" },
			{ ...good, path: "a/../../x.html" },
			{ ...good, path: "a//b.html" },
			{ ...good, path: "a\\b.html" },
			{ ...good, path: "a\0b.html" },
			{ ...good, path: "x".repeat(2000) },
			{ ...good, kind: "script" },
			{ ...good, size: -1 },
			{ ...good, size: "10" },
			{ ...good, revision: "" },
			{ ...good, revision: "r".repeat(500) },
		]) {
			expect(normalizePresented(bad, "c1"), JSON.stringify(bad)).toBeNull();
		}
	});

	it("bounds the title and note", () => {
		const p = normalizePresented({ ...good, title: "t".repeat(500), note: "n".repeat(900) }, "c")!;
		expect(p.title).toHaveLength(120);
		expect(p.note).toHaveLength(500);
	});
});

const result = (uuid: string, outputs: unknown[], status = ToolResultStatus.Success) => ({
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Result,
	uuid,
	result: { status, call: { name: "show_user", parameters: {} }, outputs, display: true },
});

describe("reading a transcript", () => {
	it("finds the file a result carries, and nothing in a failed call", () => {
		const ok = result("c1", [{ text: "Shown" }, { presented: good }]);
		expect(presentedOfToolUpdates([ok as never])?.path).toBe("out/report.html");
		const failed = {
			...result("c2", [], ToolResultStatus.Error),
			result: { status: ToolResultStatus.Error },
		};
		expect(presentedOfToolUpdates([failed as never])).toBeUndefined();
	});

	it("lists every file shown across messages, in order", () => {
		const list = presentedFilesOf([
			{ updates: [result("c1", [{ presented: good }]) as never] },
			{ updates: [] },
			{
				updates: [result("c2", [{ presented: { ...good, path: "b.svg", kind: "svg" } }]) as never],
			},
		]);
		expect(list.map((p) => [p.callId, p.path])).toEqual([
			["c1", "out/report.html"],
			["c2", "b.svg"],
		]);
	});
});

describe("the turn a shown file belongs to", () => {
	it("is the machine's own message id, else the message's, and absent when neither is known", () => {
		const list = presentedFilesOf([
			{
				id: "local-1",
				machineMessageId: "msg_a",
				updates: [result("c1", [{ presented: good }]) as never],
			},
			{ id: "local-2", updates: [result("c2", [{ presented: good }]) as never] },
			{ updates: [result("c3", [{ presented: good }]) as never] },
		]);
		expect(list.map((p) => p.turn)).toEqual(["msg_a", "local-2", undefined]);
	});
});

describe("presentedKindOfPath", () => {
	it("derives the chat's kind from the extension, case-blind", () => {
		const cases: Record<string, string> = {
			"a/p.html": "html",
			"p.HTM": "html",
			"d.svg": "svg",
			"r.md": "markdown",
			"r.markdown": "markdown",
			"t.csv": "csv",
			"d.mmd": "mermaid",
			"d.MERMAID": "mermaid",
			"c.jsx": "react",
			"c.tsx": "react",
			"i.png": "image",
			"i.JPEG": "image",
			"i.webp": "image",
			"x.pdf": "pdf",
			"a.py": "code",
			"a.mjs": "code",
			"a.go": "code",
			"a.rs": "code",
			"a.json": "code",
			"a.yml": "code",
			"a.toml": "code",
			"a.xml": "code",
			"a.scss": "code",
			"n.txt": "code",
			"run.log": "code",
			"s.sh": "code",
			"s.ps1": "code",
			"q.sql": "code",
			"n.ipynb": "file",
			"w.docx": "file",
			"w.xlsx": "file",
			"w.pptx": "file",
			"a.zip": "file",
			noext: "file",
			".gitignore": "file",
			"dir.d/noext": "file",
			constructor: "file",
			"a.constructor": "file",
		};
		for (const [path, kind] of Object.entries(cases)) {
			expect(presentedKindOfPath(path), path).toBe(kind);
		}
	});

	it("is never `slides`: a deck comes only from the agent's `as`", () => {
		expect(presentedKindOfPath("deck.md")).toBe("markdown");
		expect(presentedKindOfPath("deck.html")).toBe("html");
	});

	it("names the language a source file is highlighted as", () => {
		expect(presentedCodeLanguage("a/b.py")).toBe("python");
		expect(presentedCodeLanguage("a.tsx")).toBe("typescript");
		expect(presentedCodeLanguage("n.txt")).toBeUndefined();
		expect(presentedCodeLanguage("s.zsh")).toBe("bash");
		// a page, drawing or document shown as code (`as: code`) is highlighted as what it is
		expect(presentedCodeLanguage("p.html")).toBe("xml");
		expect(presentedCodeLanguage("d.svg")).toBe("xml");
		expect(presentedCodeLanguage("r.md")).toBe("markdown");
	});
});

describe("resolvePresentedKind", () => {
	it("trusts a recorded kind (galopin already applied `as`) and derives only for `file`", () => {
		expect(resolvePresentedKind("deck.md", "slides", 10)).toBe("slides");
		expect(resolvePresentedKind("n.txt", "html", 10)).toBe("html");
		expect(resolvePresentedKind("d.mmd", "file", 10)).toBe("mermaid");
		expect(resolvePresentedKind("w.docx", "file", 10)).toBe("file");
	});

	it("derives from the path only for a file small enough to frame", () => {
		expect(resolvePresentedKind("big.log", "file", PRESENTED_TEXT_MAX)).toBe("code");
		expect(resolvePresentedKind("big.log", "file", PRESENTED_TEXT_MAX + 1)).toBe("file");
		expect(resolvePresentedKind("big.mmd", "file", PRESENTED_TEXT_MAX + 1)).toBe("file");
	});

	it("is what normalizePresented does with a record from an older galopin (no view)", () => {
		expect(normalizePresented({ ...good, path: "out/flow.mmd", kind: "file" }, "c")?.kind).toBe(
			"mermaid"
		);
		expect(normalizePresented({ ...good, path: "out/app.py", kind: "file" }, "c")?.kind).toBe(
			"code"
		);
		expect(
			normalizePresented({ ...good, path: "out/big.log", kind: "file", size: 3 << 20 }, "c")?.kind
		).toBe("file");
		// still a machine's word: an unknown kind is dropped
		expect(normalizePresented({ ...good, kind: "deck" }, "c")).toBeNull();
	});

	it("takes a newer chat kind from `view`, and the wire kind only from the old set", () => {
		for (const [path, kind, view] of [
			["out/deck.md", "markdown", "slides"],
			["out/deck.html", "html", "slides"],
			["out/c.jsx", "file", "react"],
			["out/app.py", "file", "code"],
			["out/page.html", "html", "code"],
			["out/flow.mmd", "file", "mermaid"],
		] as const) {
			expect(normalizePresented({ ...good, path, kind, view }, "c")?.kind, path).toBe(view);
		}
		// a kind outside the old set is not a wire kind any more: an older record shape is refused
		for (const kind of ["mermaid", "react", "code", "slides"]) {
			expect(normalizePresented({ ...good, kind }, "c"), kind).toBeNull();
		}
	});

	it("ignores a view it does not know and falls back to the kind and the path", () => {
		expect(normalizePresented({ ...good, view: "holograms" }, "c")?.kind).toBe("html");
		expect(
			normalizePresented({ ...good, path: "out/app.py", kind: "file", view: "holograms" }, "c")
				?.kind
		).toBe("code");
		// a view is only ever a newer chat kind: not a way to turn a file into an image card
		expect(
			normalizePresented({ ...good, path: "a.bin", kind: "file", view: "image" }, "c")?.kind
		).toBe("file");
		expect(normalizePresented({ ...good, view: 7 }, "c")?.kind).toBe("html");
	});
});

describe("artifactKindOfPresented", () => {
	it("maps every chat kind, and no file card", () => {
		expect(
			(["html", "svg", "markdown", "csv", "mermaid", "react", "code", "slides"] as const).map(
				artifactKindOfPresented
			)
		).toEqual(["html", "svg", "markdown", "table", "mermaid", "react", "code", "slides"]);
		for (const k of ["image", "pdf", "file"] as const) {
			expect(artifactKindOfPresented(k)).toBeUndefined();
		}
	});
});

describe("buildPresentedRegistry", () => {
	const shown = [
		{ ...normalizePresented(good, "c1")! },
		{ ...normalizePresented({ ...good, revision: "r2", title: "Report v2" }, "c2")! },
		{ ...normalizePresented({ ...good, path: "p.pdf", kind: "pdf" }, "c3")! },
	];

	it("makes one artifact per path, for the text kinds only, and points every card at it", () => {
		const reg = buildPresentedRegistry(shown, {});
		expect([...reg.artifacts.keys()]).toEqual(["show:out/report.html"]);
		expect(reg.byMessageOp.get(presentedCardKey("c1"))).toEqual({
			identifier: "show:out/report.html",
			version: 1,
		});
		expect(reg.byMessageOp.get(presentedCardKey("c2"))?.identifier).toBe("show:out/report.html");
		expect(reg.byMessageOp.has(presentedCardKey("c3"))).toBe(false);
		// the latest call names it
		expect(reg.artifacts.get("show:out/report.html")!.versions[0].title).toBe("Report v2");
	});

	it("tracks the computer's word: current text, changed since, gone, unreadable", () => {
		const v = (live: Parameters<typeof buildPresentedRegistry>[1]) =>
			buildPresentedRegistry(shown, live).artifacts.get("show:out/report.html")!.versions[0];
		expect(v({})).toMatchObject({ complete: true, content: "" });
		expect(
			v({ "out/report.html": { state: "ok", revision: "r2", text: "<p>x</p>" } })
		).toMatchObject({
			content: "<p>x</p>",
			presented: { path: "out/report.html" },
		});
		expect(
			v({ "out/report.html": { state: "ok", revision: "r2", text: "x" } }).presented?.state
		).toBeUndefined();
		expect(
			v({ "out/report.html": { state: "ok", revision: "r9", text: "x" } }).presented?.state
		).toBe("changed");
		expect(v({ "out/report.html": { state: "gone" } }).presented?.state).toBe("gone");
		expect(v({ "out/report.html": { state: "error" } }).presented?.state).toBe("error");
		expect(
			v({
				"out/report.html": {
					state: "ok",
					revision: "r2",
					text: "x",
					notLoaded: [{ ref: "../a.png", reason: "outside" }],
				},
			}).presented?.notLoaded
		).toEqual(["../a.png"]);
		expect(v({ "out/report.html": { state: "ok", revision: "r2", text: "x" } }).presented).toEqual({
			path: "out/report.html",
		});
	});

	it("registers every chat kind, with a code file's language", () => {
		const one = (path: string, kind: string, text = "x", view?: string) => {
			const p = normalizePresented({ ...good, path, kind, view }, "c")!;
			const reg = buildPresentedRegistry([p], { [path]: { state: "ok", revision: "r1", text } });
			return reg.artifacts.get(`show:${path}`)?.versions[0];
		};
		expect(one("d.mmd", "file", "x", "mermaid")).toMatchObject({ type: "mermaid", content: "x" });
		expect(one("c.jsx", "file", "x", "react")).toMatchObject({ type: "react" });
		expect(one("deck.md", "markdown", "# a\n---\n# b", "slides")).toMatchObject({ type: "slides" });
		expect(one("a.py", "file", "x", "code")).toMatchObject({ type: "code", language: "python" });
		expect(one("p.html", "html", "<p>", "code")).toMatchObject({ type: "code", language: "xml" });
		expect(one("n.txt", "file", "x", "code")?.language).toBeUndefined();
		expect(one("a.png", "image")).toBeUndefined();
		expect(one("w.docx", "file")).toBeUndefined();
	});

	it("keeps the file as the version's content and carries a page's bundle as the preview alone", () => {
		const p = normalizePresented(good, "c")!;
		const live = (previewHtml?: string) => ({
			[p.path]: { state: "ok" as const, revision: "r1", text: "<p>src</p>", previewHtml },
		});
		const bundled = buildPresentedRegistry([p], live("<style>x</style><p>src</p>")).artifacts.get(
			`show:${p.path}`
		)!.versions[0];
		expect(bundled.content).toBe("<p>src</p>");
		expect(bundled.previewContent).toBe("<style>x</style><p>src</p>");
		// not bundled yet: a blank preview (never the unbundled page), the source untouched
		const waiting = buildPresentedRegistry([p], live()).artifacts.get(`show:${p.path}`)!
			.versions[0];
		expect(waiting.content).toBe("<p>src</p>");
		expect(waiting.previewContent).toBe("");
		// a document, a drawing or a markdown deck is its own preview
		const md = normalizePresented({ ...good, path: "a.md", kind: "markdown" }, "c")!;
		const mdVersion = buildPresentedRegistry([md], {
			"a.md": { state: "ok", revision: "r1", text: "# a" },
		}).artifacts.get("show:a.md")!.versions[0];
		expect(mdVersion.previewContent).toBeUndefined();
	});
});
