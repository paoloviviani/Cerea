/* eslint-disable @typescript-eslint/no-non-null-assertion -- assertions on values the test just built */
import { describe, it, expect } from "vitest";
import {
	normalizePresented,
	presentedFilesOf,
	presentedOfToolUpdates,
	referencesRelativeFiles,
} from "./presentedFile";
import { buildPresentedRegistry, presentedCardKey } from "./presentedArtifacts";
import { MessageToolUpdateType, MessageUpdateType } from "$lib/types/MessageUpdate";
import { ToolResultStatus } from "$lib/types/Tool";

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

describe("referencesRelativeFiles", () => {
	it("flags a page that names files of its own", () => {
		for (const html of [
			'<link rel="stylesheet" href="style.css">',
			"<script src='app.js'></script>",
			'<img src="img/a.png">',
			"<img src=a.png>",
			'<video src="./v.mp4"></video>',
			'<script src="/static/x.js"></script>',
		]) {
			expect(referencesRelativeFiles(html), html).toBe(true);
		}
	});

	it("leaves a self-contained page alone", () => {
		for (const html of [
			"<h1>hi</h1><style>body{}</style><script>1</script>",
			'<img src="data:image/png;base64,AAAA">',
			'<script src="https://cdn.example/x.js"></script>',
			'<script src="//cdn.example/x.js"></script>',
			'<a href="other.html">a link is not an asset</a>',
			'<img src="blob:x">',
			'<link rel="icon" href="#">',
		]) {
			expect(referencesRelativeFiles(html), html).toBe(false);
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
			v({ "out/report.html": { state: "ok", revision: "r2", text: '<img src="a.png">' } }).presented
				?.relativeFiles
		).toBe(true);
	});
});
