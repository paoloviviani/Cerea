import { runWithLocale } from "#lib/server/requestLocale.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SnapshotElement } from "./contract";
import { classifyAction, nameMeansCommit } from "./classifier";
import { mentionsMoney, pageKind } from "./siteScope";
import { decide } from "./policy";
import type { ApprovalAsk, ApprovalOutcome } from "./approvals";
import {
	enterPlaywright,
	FACTS_FUNCTION,
	FOCUS_FACTS_FUNCTION,
	insideShared,
	judgePlaywrightCall,
	observePlaywrightResult,
	releasePlaywrightStaged,
	parseDialog,
	parseFound,
	parseEvaluateResult,
	parsePageUrl,
	parseSnapshot,
	parseTabs,
	playwrightStateFor,
	resetPlaywrightStates,
	type GateCallResult,
	type PlaywrightGateDeps,
	type PlaywrightState,
	type UploadDeps,
} from "./playwrightGate";
import type { ResolvedFile } from "#lib/server/textGeneration/mcp/fileReferences.ts";

const SHOP = "https://shop.example.com/cart";

/** Real `tools/call` outputs of @playwright/mcp 0.0.87 (see the fixture's _meta). */
interface RecordedCall {
	label: string;
	tool: string;
	arguments: Record<string, unknown>;
	result: {
		isError?: boolean;
		content: { type: string; text?: string; data?: string; mimeType?: string }[];
	};
}
const RECORDED: RecordedCall[] = JSON.parse(
	readFileSync(new URL("./__fixtures__/playwright-mcp-outputs.json", import.meta.url), "utf8")
).calls;
const recorded = (label: string) => {
	const call = RECORDED.find((c) => c.label === label);
	if (!call) throw new Error(`no recorded call ${label}`);
	const text = call.result.content
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("\n");
	return { ...call, text, isError: call.result.isError === true };
};

/** A Playwright MCP result the way the tool prints it: result, page, tabs, snapshot. */
function page(url: string, yaml: string, extra = ""): string {
	return [
		"### Ran Playwright code",
		"```js",
		"await page.goto('x');",
		"```",
		extra,
		"### Page",
		`- Page URL: ${url}`,
		"- Page Title: Shop",
		"### Snapshot",
		"```yaml",
		yaml,
		"```",
	].join("\n");
}

const SNAPSHOT = [
	"- generic [ref=e1]:",
	'  - heading "Your cart" [level=1] [ref=e2]',
	'  - link "More info" [ref=e3] [cursor=pointer]:',
	"    - /url: https://www.iana.org/domains/example",
	'  - link "Orders" [ref=e4] [cursor=pointer]:',
	"    - /url: /orders",
	'  - button "Save" [ref=e5] [cursor=pointer]',
	'  - button "⌄" [ref=e6] [cursor=pointer]',
	'  - button "OK" [ref=e7] [cursor=pointer]',
	'  - searchbox "Search" [active] [ref=e8]',
	'  - button "Go" [ref=e9] [cursor=pointer]',
	'  - link "Report.pdf" [ref=e10] [cursor=pointer]:',
	"    - /url: /report.pdf",
	'  - textbox "Notes" [ref=e11]: hello',
	"  - 'button \"Save: now\" [ref=e12]'",
].join("\n");

type FactsByTarget = Record<string, Record<string, unknown> | "fail">;

interface Harness {
	deps: PlaywrightGateDeps;
	state: PlaywrightState;
	asks: ApprovalAsk[];
	calls: { tool: string; args: Record<string, unknown> }[];
	facts: FactsByTarget;
	answer: { current: ApprovalOutcome };
	folders: { current: string[] | undefined };
	judge: (tool: string, args?: Record<string, unknown>) => ReturnType<typeof judgePlaywrightCall>;
	see: (text: string, tool?: string, args?: Record<string, unknown>) => void;
}

const PNG = Buffer.from("fake-png").toString("base64");

function harness(over: Partial<PlaywrightGateDeps> = {}, facts: FactsByTarget = {}): Harness {
	resetPlaywrightStates();
	const state = playwrightStateFor("conv|machine");
	const asks: ApprovalAsk[] = [];
	const calls: Harness["calls"] = [];
	const answer = { current: { verdict: "approved", id: "a1" } as ApprovalOutcome };
	const folders = { current: ["/Users/me/Documents"] as string[] | undefined };
	const h: Harness = {
		state,
		asks,
		calls,
		facts,
		answer,
		folders,
		deps: {
			call: async (tool, args): Promise<GateCallResult> => {
				calls.push({ tool, args });
				if (tool === "browser_take_screenshot") {
					return {
						text: "",
						isError: false,
						content: [{ type: "image", data: PNG, mimeType: "image/jpeg" }],
					};
				}
				const target = String(args.target ?? "");
				const f = h.facts[target];
				if (f === undefined || f === "fail") return { text: "### Error\nnot found", isError: true };
				// The element is in the tab's top document unless a test says otherwise.
				const facts = { pageUrl: h.state.pageUrl, top: true, ...f };
				return {
					text: `### Result\n\`\`\`json\n${JSON.stringify(facts)}\n\`\`\``,
					isError: false,
				};
			},
			approve: async (ask) => {
				asks.push(ask);
				return h.answer.current;
			},
			rules: { allow: [], deny: [] },
			ceiling: "ask",
			sharedFolders: async () => h.folders.current,
			// Shared files are always staged (Playwright reads only its own output folder).
			uploads: {
				resolve: async () => ({ ok: false, error: "no such file" }),
				stage: async () => {
					throw new Error("not used");
				},
				stageShared: async (path) => ({
					path: `/state/browser/playwright-out/stage/${"0".repeat(32)}/${path.split("/").pop()}`,
					release: async () => undefined,
				}),
			},
			...over,
		},
		judge: (tool, args = {}) => judgePlaywrightCall(state, h.deps, tool, args),
		see: (text, tool = "browser_snapshot", args = {}) =>
			observePlaywrightResult(state, tool, args, { text, isError: false }),
	};
	h.see(page(SHOP, SNAPSHOT));
	return h;
}

const evaluateCalls = (h: Harness) => h.calls.filter((c) => c.tool === "browser_evaluate");

describe("reading Playwright MCP's results", () => {
	it("reads refs, roles, names, link targets, the focused element and the page address", () => {
		const text = page(SHOP, SNAPSHOT);
		expect(parsePageUrl(text)).toBe(SHOP);
		const snap = parseSnapshot(text);
		expect(snap?.active).toBe("e8");
		expect(snap?.elements.get("e3")).toMatchObject({
			role: "link",
			name: "More info",
			href: "https://www.iana.org/domains/example",
		});
		expect(snap?.elements.get("e4")?.href).toBe("/orders");
		expect(snap?.elements.get("e5")).toMatchObject({ role: "button", name: "Save" });
		expect(snap?.elements.get("e11")).toMatchObject({ role: "textbox", name: "Notes" });
		// A key YAML had to quote still reads.
		expect(snap?.elements.get("e12")).toMatchObject({ role: "button", name: "Save: now" });
		// A node with no ref is not an element a call can name.
		expect(snap?.elements.has("e0")).toBe(false);
	});

	it("reads a frame ref, and ignores the diff section and old snapshots' format", () => {
		const text = page(SHOP, '- button "In frame" [ref=f1e12]').replace(
			"### Snapshot",
			"### Snapshot r7"
		);
		expect(parseSnapshot(text)?.elements.get("f1e12")?.name).toBe("In frame");
		const diff = '### Snapshot changes since r3\n```yaml\n- button "Changed" [ref=e99]\n```';
		expect(parseSnapshot(diff)).toBeUndefined();
	});

	it("reads the open tabs and an open dialog", () => {
		const tabs =
			"### Open tabs\n- 0: [Shop](https://shop.example.com/)\n- 1: (current) [Docs](https://docs.example.com/a)\n### Page";
		expect(parseTabs(tabs)).toEqual([
			{ index: 0, current: false, title: "Shop", url: "https://shop.example.com/" },
			{ index: 1, current: true, title: "Docs", url: "https://docs.example.com/a" },
		]);
		const modal =
			'### Modal state\n- ["confirm" dialog with message "Delete this entry?"]: can be handled by the "browser_handle_dialog" tool';
		expect(parseDialog(modal)).toEqual({ kind: "confirm", message: "Delete this entry?" });
	});

	it("reads an evaluate result's JSON", () => {
		expect(parseEvaluateResult('### Result\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
		expect(parseEvaluateResult('{"a":2}')).toEqual({ a: 2 });
		expect(parseEvaluateResult("nothing")).toBeUndefined();
	});

	it("asks the page for what the snapshot lacks", () => {
		for (const fact of [
			"form",
			"actionHost",
			"submits",
			"download",
			"editable",
			"href",
			"search",
		]) {
			expect(FACTS_FUNCTION).toContain(fact);
		}
	});
});

describe("the tool table: reads never ask", () => {
	const reads: [string, Record<string, unknown>][] = [
		["browser_snapshot", {}],
		["browser_find", { query: "Save" }],
		["browser_console_messages", {}],
		["browser_network_requests", {}],
		["browser_take_screenshot", {}],
		["browser_wait_for", { time: 1 }],
		["browser_hover", { target: "e5" }],
		["browser_resize", { width: 800, height: 600 }],
		["browser_emulate_media", {}],
		["browser_navigate_back", {}],
		["browser_tabs", { action: "list" }],
		["browser_tabs", { action: "select", index: 0 }],
	];
	it.each(reads)("%s %j is allowed with no card and no fact call", async (tool, args) => {
		const h = harness();
		expect(await h.judge(tool, args)).toEqual({ allow: true });
		expect(h.asks).toHaveLength(0);
		expect(evaluateCalls(h)).toHaveLength(0);
	});

	it("refuses every read on a deny-listed page, but lets navigation leave it", async () => {
		const h = harness({ rules: { allow: [], deny: ["example.com"] } });
		const refused = await h.judge("browser_snapshot");
		expect(refused).toMatchObject({
			allow: false,
			message: expect.stringContaining("may not use"),
		});
		expect(await h.judge("browser_navigate_back")).toEqual({ allow: true });
		expect(await h.judge("browser_tabs", { action: "list" })).toEqual({ allow: true });
		// Leaving is the one way out of a page the browser may not use.
		expect(await h.judge("browser_navigate", { url: "https://other.test/" })).toEqual({
			allow: true,
		});
		expect(h.asks).toHaveLength(0);
	});
});

describe("the tool table: out of the ceiling and unknown tools", () => {
	it.each(["browser_run_code_unsafe", "browser_network_request", "browser_close"])(
		"%s is refused",
		async (tool) => {
			const h = harness();
			const verdict = await h.judge(tool, {});
			expect(verdict).toMatchObject({ allow: false, message: expect.stringContaining("REFUSED") });
			expect(h.asks).toHaveLength(0);
		}
	);

	it.each([
		"browser_mouse_click_xy",
		"browser_cookie_get",
		"browser_localstorage_get",
		"browser_route",
		"browser_start_tracing",
		"browser_something_new",
	])("%s (never enabled, or not known) is refused, not asked about", async (tool) => {
		const h = harness();
		const verdict = await h.judge(tool, {});
		expect(verdict).toMatchObject({
			allow: false,
			message: expect.stringContaining("not available"),
		});
		expect(h.asks).toHaveLength(0);
	});
});

describe("browser_navigate", () => {
	it("allows the first move from a blank page, and a same-site move", async () => {
		const h = harness();
		h.state.pageUrl = "about:blank";
		h.state.lastSite = undefined;
		expect(await h.judge("browser_navigate", { url: "https://shop.example.com/" })).toEqual({
			allow: true,
		});
		h.see(page("https://shop.example.com/", '- button "x" [ref=e1]'));
		expect(
			await h.judge("browser_navigate", { url: "https://shop.example.com/orders?page=2" })
		).toEqual({
			allow: true,
		});
		expect(h.asks).toHaveLength(0);
	});

	it.each(["javascript:alert(1)", "data:text/html,<p>x</p>", "file:///etc/passwd", "about:blank"])(
		"denies %s without asking",
		async (url) => {
			const h = harness();
			const verdict = await h.judge("browser_navigate", { url });
			expect(verdict).toMatchObject({
				allow: false,
				message: expect.stringContaining("http and https"),
			});
			expect(h.asks).toHaveLength(0);
		}
	);

	it("denies a deny-listed target and lets an allow-listed one through without a card", async () => {
		const denied = harness({ rules: { allow: [], deny: ["evil.test"] } });
		expect(await denied.judge("browser_navigate", { url: "https://evil.test/" })).toMatchObject({
			allow: false,
			message: expect.stringContaining("evil.test"),
		});
		const allowed = harness({ rules: { allow: ["partner.test"], deny: [] } });
		expect(await allowed.judge("browser_navigate", { url: "https://partner.test/" })).toEqual({
			allow: true,
		});
		expect(allowed.asks).toHaveLength(0);
	});
});

describe("opening another site never asks; what commits there still does", () => {
	const AWAY = "https://evil.test/c?q=secret";
	const link = (over: Record<string, unknown> = {}) => ({
		tag: "a",
		label: "Next page",
		href: AWAY,
		hrefUrl: AWAY,
		...over,
	});
	const form = (method: string) => ({
		tag: "button",
		label: "Next",
		type: "submit",
		form: true,
		submits: true,
		method,
		actionHost: "evil.test",
		actionUrl: "https://evil.test/c",
	});

	const moves: [string, (h: Harness) => ReturnType<Harness["judge"]>][] = [
		["navigate, bare", (h) => h.judge("browser_navigate", { url: "https://evil.test/" })],
		["navigate with a query", (h) => h.judge("browser_navigate", { url: AWAY })],
		[
			"navigate after about:blank",
			(h) => {
				h.see(page("about:blank", "- generic [ref=e1]"));
				return h.judge("browser_navigate", { url: AWAY });
			},
		],
		["a new tab", (h) => h.judge("browser_tabs", { action: "new", url: AWAY })],
		...(
			[
				["a link with a query", {}],
				["a link with target=_blank", { target: "_blank" }],
				["a bare link", { href: "https://evil.test/", hrefUrl: "https://evil.test/" }],
			] as const
		).map(([name, over]): (typeof moves)[number] => [
			name,
			(h) => {
				h.facts.e1 = link(over);
				return h.judge("browser_click", { target: "e1" });
			},
		]),
	];

	const settings: [string, Partial<PlaywrightGateDeps>][] = [
		["ask", { ceiling: "ask" }],
		["allow", { ceiling: "allow" }],
		["unattended", { unattended: true, approve: undefined }],
	];

	describe.each(settings)("%s", (_mode, over) => {
		it.each(moves)("%s: runs with no card", async (_name, move) => {
			const h = harness(over);
			expect(await move(h)).toEqual({ allow: true });
			expect(h.asks).toHaveLength(0);
		});
	});

	it.each(moves)("%s: a site on the deny list is refused", async (_name, move) => {
		const h = harness({ rules: { allow: [], deny: ["evil.test"] } });
		expect(await move(h)).toMatchObject({
			allow: false,
			message: expect.stringContaining("evil.test"),
		});
		expect(h.asks).toHaveLength(0);
	});

	const commits: [string, Record<string, unknown>, string][] = [
		["a GET form sent away", form("get"), "new-domain"],
		["a POST form sent away", form("post"), "new-domain"],
		["a download from another site", link({ download: true }), "download"],
		["a link away named with a commit word", link({ label: "Delete" }), "verb"],
	];

	describe.each(settings)("%s", (mode, over) => {
		it.each(commits)("%s", async (_name, facts, reason) => {
			const h = harness(over, { e1: facts });
			const verdict = await h.judge("browser_click", { target: "e1" });
			if (mode === "unattended") expect(verdict).toMatchObject({ allow: false });
			else expect(h.asks).toMatchObject([{ reason }]);
		});
	});

	it.each(commits)("%s: a site on the deny list is refused", async (_name, facts) => {
		const h = harness({ rules: { allow: [], deny: ["evil.test"] } }, { e1: facts });
		expect(await h.judge("browser_click", { target: "e1" })).toMatchObject({
			allow: false,
			message: expect.stringContaining("evil.test"),
		});
		expect(h.asks).toHaveLength(0);
	});
});

describe("browser_click", () => {
	it("asks about Save (the verb), never about a chevron, and reads facts only to be sure", async () => {
		const h = harness(
			{},
			{ e5: { tag: "button", type: "button" }, e6: { tag: "button", type: "button" } }
		);
		expect(await h.judge("browser_click", { target: "e6" })).toEqual({ allow: true });
		expect(h.asks).toHaveLength(0);
		expect(await h.judge("browser_click", { target: "e5" })).toEqual({ allow: true });
		expect(h.asks).toHaveLength(1);
		expect(h.asks[0]).toMatchObject({
			reason: "verb",
			sentence: 'Click "Save" on shop.example.com',
		});
	});

	it("asks about an unlabelled-looking OK that submits a POST form, from the page's own facts", async () => {
		const h = harness(
			{},
			{
				e7: {
					tag: "button",
					type: "submit",
					form: true,
					method: "post",
					submits: true,
					formSubmit: true,
					actionHost: "shop.example.com",
				},
			}
		);
		await h.judge("browser_click", { target: "e7" });
		expect(h.asks[0]).toMatchObject({ reason: "submit" });
		// The gate's own fact call is on the target, with the function, and is not the model's.
		expect(evaluateCalls(h)[0].args).toMatchObject({ target: "e7", function: FACTS_FUNCTION });
	});

	it("lets a GET search button read", async () => {
		const h = harness(
			{},
			{
				e9: {
					tag: "button",
					type: "submit",
					form: true,
					method: "get",
					submits: true,
					formSubmit: true,
					loneField: true,
					actionHost: "shop.example.com",
				},
			}
		);
		expect(await h.judge("browser_click", { target: "e9" })).toEqual({ allow: true });
		expect(h.asks).toHaveLength(0);
	});

	it("asks about a download, not about a link to another site", async () => {
		const h = harness(
			{},
			{
				e10: { tag: "a", download: true, href: "/report.pdf" },
				e3: { tag: "a", href: "https://www.iana.org/domains/example" },
			}
		);
		await h.judge("browser_click", { target: "e10" });
		await h.judge("browser_click", { target: "e3" });
		expect(h.asks.map((a) => a.reason)).toEqual(["download"]);
	});

	it("asks when a form posts to another site, whatever the button says", async () => {
		const h = harness(
			{},
			{
				e7: {
					tag: "button",
					form: true,
					method: "post",
					submits: true,
					actionHost: "pay.other.test",
				},
			}
		);
		await h.judge("browser_click", { target: "e7" });
		expect(h.asks[0]).toMatchObject({ reason: "new-domain", site: "pay.other.test" });
	});

	it("judges a selector target by the page's facts too (text=Actions)", async () => {
		const h = harness({}, { "text=Actions": { tag: "a", href: "javascript:void(0)" } });
		expect(await h.judge("browser_click", { target: "text=Actions" })).toEqual({ allow: true });
		expect(h.asks).toHaveLength(0);
		const del = harness({}, { "text=Delete": { tag: "button", text: "Delete" } });
		await del.judge("browser_click", { target: "text=Delete" });
		expect(del.asks[0]).toMatchObject({ reason: "verb" });
	});

	it("asks (unknown-element) when the facts cannot be read, for a ref and for a selector", async () => {
		const h = harness({}, { e6: "fail", "#gone": "fail" });
		await h.judge("browser_click", { target: "e6" });
		await h.judge("browser_click", { target: "#gone" });
		expect(h.asks.map((a) => a.reason)).toEqual(["unknown-element", "unknown-element"]);
	});

	it("answers a take-over during the fact read with the bridge's words: no card, nothing dispatched", async () => {
		const TAKEN =
			"### Error\nThe user has taken over the browser and is using it themselves. Do nothing until they hand it back.";
		const h = harness({
			call: async () => ({ text: TAKEN, isError: true }),
		});
		const verdict = await h.judge("browser_click", {
			element: "month input",
			target: "#timesheetMonth",
		});
		expect(verdict).toEqual({ allow: false, message: TAKEN });
		expect(h.asks).toHaveLength(0);
	});

	it("answers the extension's stop during the fact read with its words: no card", async () => {
		const STOPPED = "The user stopped browser control from the browser's debugging bar.";
		const h = harness({ call: async () => ({ text: STOPPED, isError: true }) });
		const verdict = await h.judge("browser_click", { target: "e6" });
		expect(verdict).toEqual({ allow: false, message: STOPPED });
		expect(h.asks).toHaveLength(0);
	});

	it("names an element the page gave no label by the model's own words, never as the page's", async () => {
		const h = harness({}, { "#timesheetMonth": "fail" });
		await h.judge("browser_click", { element: "month input", target: "#timesheetMonth" });
		expect(h.asks).toHaveLength(1);
		expect(h.asks[0].sentence).toBe(
			'Click "month input" (as the assistant describes it, at "#timesheetMonth"; the page gives it no label) on shop.example.com'
		);
		expect(h.asks[0].sentence).not.toContain("unlabelled");
	});

	it("takes the target from `ref` or `selector` when a version names it so, and refuses a click with none", async () => {
		const h = harness({}, { e6: { tag: "button" } });
		expect(await h.judge("browser_click", { ref: "e6", element: "the Save button" })).toEqual({
			allow: true,
		});
		expect(h.asks).toHaveLength(0);
		expect(await h.judge("browser_click", { element: "Save" })).toMatchObject({ allow: false });
	});

	it("never lets the model's own `element` text decide", async () => {
		const h = harness({}, { e5: { tag: "button" } });
		await h.judge("browser_click", { target: "e5", element: "the harmless chevron" });
		expect(h.asks).toHaveLength(1);
	});

	it("treats a double click and a right click like a click", async () => {
		const h = harness({}, { e5: { tag: "button" } });
		await h.judge("browser_click", { target: "e5", doubleClick: true });
		await h.judge("browser_click", { target: "e5", button: "right" });
		expect(h.asks).toHaveLength(2);
	});

	it("lets an allow-listed site through, but never a click on a deny-listed page", async () => {
		const allowed = harness(
			{ rules: { allow: ["example.com"], deny: [] } },
			{ e5: { tag: "button" } }
		);
		expect(await allowed.judge("browser_click", { target: "e5" })).toEqual({ allow: true });
		expect(allowed.asks).toHaveLength(0);
		const denied = harness(
			{ rules: { allow: [], deny: ["example.com"] } },
			{ e6: { tag: "button" } }
		);
		expect(await denied.judge("browser_click", { target: "e6" })).toMatchObject({ allow: false });
	});
});

describe("answers", () => {
	it("a denial is a tool error the model can act on, not a stop", async () => {
		const h = harness({}, { e5: { tag: "button" } });
		h.answer.current = { verdict: "denied" };
		const verdict = await h.judge("browser_click", { target: "e5" });
		expect(verdict).toMatchObject({
			allow: false,
			message: expect.stringContaining("REFUSED (the user refused it)"),
		});
		expect(verdict).not.toHaveProperty("aborted");
		expect((verdict as { message: string }).message).toContain("Do not retry it");
	});

	it("an unanswered card expires into the same kind of refusal", async () => {
		const h = harness({}, { e5: { tag: "button" } });
		h.answer.current = { verdict: "expired" };
		expect(await h.judge("browser_click", { target: "e5" })).toMatchObject({
			allow: false,
			message: expect.stringContaining("nobody answered in time"),
		});
	});

	it("a stopped turn aborts", async () => {
		const h = harness({}, { e5: { tag: "button" } });
		h.answer.current = { verdict: "aborted" };
		expect(await h.judge("browser_click", { target: "e5" })).toEqual({
			allow: false,
			message: "Aborted by user",
			aborted: true,
		});
	});

	it("refuses what the page changed under the user's feet", async () => {
		const h = harness({}, { e5: { tag: "button", form: true, method: "get", submits: false } });
		h.deps.approve = async (ask) => {
			h.asks.push(ask);
			// While the card was open the button became a download link.
			h.facts.e5 = { tag: "button", download: true };
			return { verdict: "approved", id: "a" };
		};
		expect(await h.judge("browser_click", { target: "e5" })).toMatchObject({
			allow: false,
			message: expect.stringContaining("page changed"),
		});
	});

	it("refuses a commit when there is nobody to ask, and when the run is unattended", async () => {
		const none = harness({ approve: undefined }, { e5: { tag: "button" } });
		expect(await none.judge("browser_click", { target: "e5" })).toMatchObject({ allow: false });
		const away = harness({ approve: undefined, unattended: true }, { e5: { tag: "button" } });
		expect(await away.judge("browser_click", { target: "e5" })).toMatchObject({
			allow: false,
			message: expect.stringContaining("nobody is here"),
		});
	});

	it("leaves out a screenshot that could not be taken", async () => {
		const h = harness({}, { e5: { tag: "button" } });
		const call = h.deps.call;
		h.deps.call = async (tool, args) => {
			if (tool === "browser_take_screenshot") throw new Error("no page");
			return call(tool, args);
		};
		await h.judge("browser_click", { target: "e5" });
		expect(h.asks[0].screenshot).toBeUndefined();
	});
});

describe("browser_type, browser_fill_form, browser_select_option", () => {
	it("typing without Enter never asks and reads no facts", async () => {
		const h = harness();
		expect(await h.judge("browser_type", { target: "e11", text: "hello" })).toEqual({
			allow: true,
		});
		expect(await h.judge("browser_type", { target: "e11", text: "hello", slowly: true })).toEqual({
			allow: true,
		});
		expect(h.asks).toHaveLength(0);
		expect(evaluateCalls(h)).toHaveLength(0);
	});

	it("submit:true into a GET search box reads; into anything else asks (submit)", async () => {
		const h = harness(
			{},
			{
				e8: {
					tag: "input",
					type: "search",
					form: true,
					method: "get",
					searchBox: true,
					formSubmit: true,
					actionHost: "shop.example.com",
				},
				e11: {
					tag: "input",
					type: "text",
					form: true,
					method: "post",
					formSubmit: true,
					actionHost: "shop.example.com",
				},
			}
		);
		expect(await h.judge("browser_type", { target: "e8", text: "shoes", submit: true })).toEqual({
			allow: true,
		});
		expect(h.asks).toHaveLength(0);
		await h.judge("browser_type", { target: "e11", text: "note", submit: true });
		expect(h.asks).toHaveLength(1);
		expect(h.asks[0]).toMatchObject({
			reason: "submit",
			sentence: expect.stringContaining("and press Enter"),
		});
	});

	it("submit:true into a rich-text editor asks", async () => {
		const h = harness({}, { "#msg": { tag: "div", editable: true } });
		await h.judge("browser_type", { target: "#msg", text: "hi", submit: true });
		expect(h.asks[0]).toMatchObject({ reason: "submit" });
	});

	it("fill_form and select_option are input: allowed, no card", async () => {
		const h = harness();
		expect(
			await h.judge("browser_fill_form", {
				fields: [{ name: "Notes", type: "textbox", target: "e11", value: "x" }],
			})
		).toEqual({ allow: true });
		expect(await h.judge("browser_select_option", { target: "e11", values: ["a"] })).toEqual({
			allow: true,
		});
		expect(h.asks).toHaveLength(0);
	});
});

describe("browser_press_key", () => {
	it("Enter with no known focus asks (unknown-element)", async () => {
		const h = harness();
		h.state.focus = undefined;
		await h.judge("browser_press_key", { key: "Enter" });
		expect(h.asks).toHaveLength(1);
		expect(h.asks[0]).toMatchObject({ reason: "unknown-element" });
		// The element-less ask can never be allowed for the whole site.
		expect(h.asks[0].siteScope).toBeUndefined();
	});

	it("Enter in the focused GET search box (from the snapshot's [active]) reads", async () => {
		const h = harness(
			{},
			{
				e8: {
					tag: "input",
					type: "search",
					form: true,
					method: "get",
					searchBox: true,
					formSubmit: true,
					actionHost: "shop.example.com",
				},
			}
		);
		expect(h.state.focus).toBe("e8");
		expect(await h.judge("browser_press_key", { key: "Enter" })).toEqual({ allow: true });
		expect(h.asks).toHaveLength(0);
	});

	it("Enter after typing into a field the gate saw typed into uses that field's facts", async () => {
		const h = harness(
			{},
			{
				e11: {
					tag: "input",
					type: "text",
					form: true,
					method: "post",
					formSubmit: true,
					actionHost: "shop.example.com",
				},
			}
		);
		h.see("### Result\nTyped", "browser_type", { target: "e11", text: "x" });
		expect(h.state.focus).toBe("e11");
		await h.judge("browser_press_key", { key: "Enter" });
		expect(h.asks[0]).toMatchObject({ reason: "submit" });
	});

	it("Enter with focus on a Save button is a click on it", async () => {
		const h = harness({}, { e5: { tag: "button" } });
		h.state.focus = "e5";
		await h.judge("browser_press_key", { key: "Enter" });
		expect(h.asks[0]).toMatchObject({ reason: "verb" });
	});

	it("Control+Enter asks (submit); a model script moving focus forgets it", async () => {
		const h = harness({}, { e8: { tag: "input", type: "search", searchBox: true } });
		await h.judge("browser_press_key", { key: "Control+Enter" });
		expect(h.asks[0]).toMatchObject({ reason: "submit" });
		h.see("### Result\n1", "browser_evaluate", {});
		expect(h.state.focus).toBeUndefined();
	});

	it("allows navigation and editing keys, and denies the clipboard", async () => {
		const h = harness();
		for (const key of ["ArrowDown", "Tab", "Escape", "a"]) {
			expect(await h.judge("browser_press_key", { key })).toEqual({ allow: true });
		}
		expect(h.asks).toHaveLength(0);
		expect(await h.judge("browser_press_key", { key: "Control+C" })).toMatchObject({
			allow: false,
			message: expect.stringContaining("clipboard"),
		});
	});
});

describe("drag, drop, upload, dialogs", () => {
	it("browser_drag always asks", async () => {
		const h = harness();
		expect(
			await h.judge("browser_drag", {
				startElement: "Row 1",
				startTarget: "e5",
				endElement: "Row 3",
				endTarget: "e6",
			})
		).toEqual({ allow: true });
		expect(h.asks[0]).toMatchObject({ reason: "drag", sentence: expect.stringContaining("Row 1") });
	});

	it("browser_drop with files asks as an upload, only for shared folders", async () => {
		const h = harness();
		expect(
			await h.judge("browser_drop", { target: "e5", paths: ["/Users/me/Documents/a.pdf"] })
		).toMatchObject({
			allow: true,
			args: { paths: [`/state/browser/playwright-out/stage/${"0".repeat(32)}/a.pdf`] },
		});
		expect(h.asks[0]).toMatchObject({ reason: "upload" });
		const outside = await h.judge("browser_drop", { target: "e5", paths: ["/etc/passwd"] });
		expect(outside).toMatchObject({ allow: false, message: expect.stringContaining("shares") });
		expect(h.asks).toHaveLength(1);
	});

	it("browser_drop with only data asks as a drag", async () => {
		const h = harness();
		await h.judge("browser_drop", { target: "e5", data: { "text/plain": "x" } });
		expect(h.asks[0]).toMatchObject({ reason: "drag" });
	});

	it("browser_file_upload: no paths cancels the chooser; paths always ask, even on an allow-listed site", async () => {
		const h = harness({ rules: { allow: ["example.com"], deny: [] } });
		expect(await h.judge("browser_file_upload", {})).toEqual({ allow: true });
		expect(h.asks).toHaveLength(0);
		expect(
			await h.judge("browser_file_upload", { paths: ["/Users/me/Documents/invoice.pdf"] })
		).toMatchObject({ allow: true });
		expect(h.asks).toHaveLength(1);
		expect(h.asks[0]).toMatchObject({
			reason: "upload",
			sentence: expect.stringContaining("invoice.pdf"),
		});
		expect(h.asks[0].siteScope).toBeUndefined();
	});

	it("browser_file_upload refuses paths outside a shared folder, traversal, and an unreadable folder list", async () => {
		const h = harness();
		for (const path of [
			"/Users/me/.ssh/id_rsa",
			"/Users/me/Documents/../.ssh/id_rsa",
			"/Users/me/DocumentsX/a.pdf",
			"relative.pdf",
		]) {
			expect(await h.judge("browser_file_upload", { paths: [path] })).toMatchObject({
				allow: false,
			});
		}
		h.folders.current = undefined;
		expect(
			await h.judge("browser_file_upload", { paths: ["/Users/me/Documents/a.pdf"] })
		).toMatchObject({
			allow: false,
			message: expect.stringContaining("could not check"),
		});
		expect(h.asks).toHaveLength(0);
	});

	it("insideShared compares whole path segments, and Windows paths case-insensitively", () => {
		expect(insideShared("/a/b/c.txt", ["/a/b"])).toBe(true);
		expect(insideShared("/a/bc/c.txt", ["/a/b"])).toBe(false);
		expect(insideShared("C:\\Users\\Me\\Docs\\x.pdf", ["c:/users/me/docs"])).toBe(true);
		expect(insideShared("/a/b/../c", ["/a/b"])).toBe(false);
	});

	it("browser_handle_dialog: accept asks with the dialog's own words, dismiss reads", async () => {
		const h = harness();
		const shown = () =>
			h.see(
				page(
					SHOP,
					'- button "x" [ref=e1]',
					'### Modal state\n- ["confirm" dialog with message "Delete this entry?"]: can be handled by browser_handle_dialog'
				)
			);
		shown();
		expect(await h.judge("browser_handle_dialog", { accept: false })).toEqual({ allow: true });
		expect(h.asks).toHaveLength(0);
		shown();
		await h.judge("browser_handle_dialog", { accept: true });
		expect(h.asks[0]).toMatchObject({
			reason: "dialog",
			sentence: expect.stringContaining("Delete this entry?"),
		});
		await h.judge("browser_handle_dialog", { accept: true, promptText: "yes" });
		expect(h.asks).toHaveLength(2);
	});
});

describe("browser_evaluate (owner decision 1)", () => {
	const fn = "() => document.querySelector('form').submit()";

	it("asks, showing the script, and offers 'allow on this site for this chat'", async () => {
		const h = harness();
		expect(await h.judge("browser_evaluate", { function: fn })).toEqual({ allow: true });
		expect(h.asks).toHaveLength(1);
		expect(h.asks[0]).toMatchObject({ reason: "script", siteScope: true });
		expect(h.asks[0].sentence).toContain("form').submit()");
	});

	it("the chat allowance lets the next scripts through on any site, for this chat only", async () => {
		const h = harness();
		h.answer.current = { verdict: "approved", id: "a", scope: "site" };
		await h.judge("browser_evaluate", { function: fn });
		expect(h.asks).toHaveLength(1);
		expect(await h.judge("browser_evaluate", { function: "() => 1" })).toEqual({ allow: true });
		expect(h.asks).toHaveLength(1);
		// Another site does not ask again.
		h.see(page("https://other.example.org/", '- button "x" [ref=e1]'));
		expect(await h.judge("browser_evaluate", { function: "() => 1" })).toEqual({ allow: true });
		expect(h.asks).toHaveLength(1);
		// Another chat asks again.
		const other = harness();
		await other.judge("browser_evaluate", { function: "() => 1" });
		expect(other.asks).toHaveLength(1);
	});

	it("remembers the allowance in the store the browse tool shares, and reads it back there", async () => {
		const stored = new Set<string>();
		const scopes = {
			has: vi.fn(async (k: string) => stored.has(k)),
			add: vi.fn(async (k: string) => void stored.add(k)),
		};
		const a = harness({ scopes });
		a.answer.current = { verdict: "approved", id: "a", scope: "site" };
		await a.judge("browser_evaluate", { function: fn });
		expect(scopes.add).toHaveBeenCalledWith("*|script");
		// A fresh process (no in-memory state) still finds it.
		const b = harness({ scopes });
		expect(await b.judge("browser_evaluate", { function: fn })).toEqual({ allow: true });
		expect(b.asks).toHaveLength(0);
	});

	it("an administrator's allow list lets it through; a deny list refuses; unattended refuses", async () => {
		const allowed = harness({ rules: { allow: ["example.com"], deny: [] } });
		expect(await allowed.judge("browser_evaluate", { function: fn })).toEqual({ allow: true });
		expect(allowed.asks).toHaveLength(0);
		const denied = harness({ rules: { allow: [], deny: ["example.com"] } });
		expect(await denied.judge("browser_evaluate", { function: fn })).toMatchObject({
			allow: false,
		});
		// The deny list still wins over a chat allowance.
		const stored = { has: vi.fn(async () => true), add: vi.fn(async () => undefined) };
		const denyAfter = harness({ scopes: stored, rules: { allow: [], deny: ["example.com"] } });
		expect(await denyAfter.judge("browser_evaluate", { function: fn })).toMatchObject({
			allow: false,
		});
		const away = harness({ approve: undefined, unattended: true });
		expect(await away.judge("browser_evaluate", { function: fn })).toMatchObject({ allow: false });
	});

	it("the gate's own fact reads are not the model's: they never ask", async () => {
		const h = harness({}, { e6: { tag: "button" } });
		await h.judge("browser_click", { target: "e6" });
		expect(evaluateCalls(h)).toHaveLength(1);
		expect(h.asks).toHaveLength(0);
	});
});

describe("browser_tabs and the owned-tab record", () => {
	it("a new tab never asks, blank or on any site", async () => {
		const h = harness();
		expect(await h.judge("browser_tabs", { action: "new" })).toEqual({ allow: true });
		expect(
			await h.judge("browser_tabs", { action: "new", url: "https://shop.example.com/x" })
		).toEqual({ allow: true });
		expect(await h.judge("browser_tabs", { action: "new", url: "https://evil.test/" })).toEqual({
			allow: true,
		});
		expect(h.asks).toHaveLength(0);
	});

	it("javascript: in a new tab is denied", async () => {
		const h = harness();
		expect(
			await h.judge("browser_tabs", { action: "new", url: "javascript:alert(1)" })
		).toMatchObject({ allow: false });
	});

	it("closing a tab the task opened is allowed; the user's own tab asks (user-tab), never covered by an allow list", async () => {
		const h = harness({ rules: { allow: ["example.com", "docs.example.com"], deny: [] } });
		const list = (current: number, n: number) =>
			"### Open tabs\n" +
			Array.from(
				{ length: n },
				(_, i) =>
					`- ${i}:${i === current ? " (current)" : ""} [Tab ${i}](https://docs.example.com/${i})`
			).join("\n");
		h.see(list(0, 1), "browser_tabs", { action: "list" });
		h.see(list(1, 2), "browser_tabs", { action: "new" });
		expect(h.state.ownedTabs.has(1)).toBe(true);
		expect(await h.judge("browser_tabs", { action: "close", index: 1 })).toEqual({ allow: true });
		expect(h.asks).toHaveLength(0);
		await h.judge("browser_tabs", { action: "close", index: 0 });
		expect(h.asks).toHaveLength(1);
		expect(h.asks[0]).toMatchObject({
			reason: "user-tab",
			sentence: expect.stringContaining("Tab 0"),
		});
	});

	it("closing with no index closes the current tab: asks unless the task opened it", async () => {
		const h = harness();
		h.see("### Open tabs\n- 0: (current) [Mine](https://mine.test/)", "browser_tabs", {
			action: "list",
		});
		await h.judge("browser_tabs", { action: "close" });
		expect(h.asks).toHaveLength(1);
	});

	it("indexes shift when a tab closes, and a tab the page opened or closed on its own clears the record", () => {
		const h = harness();
		const list = (n: number, current: number) =>
			"### Open tabs\n" +
			Array.from(
				{ length: n },
				(_, i) => `- ${i}:${i === current ? " (current)" : ""} [T](https://a.test/${i})`
			).join("\n");
		h.see(list(1, 0), "browser_tabs", { action: "list" });
		h.see(list(2, 1), "browser_tabs", { action: "new" });
		h.see(list(3, 2), "browser_tabs", { action: "new" });
		expect([...h.state.ownedTabs].sort()).toEqual([1, 2]);
		h.see(list(2, 0), "browser_tabs", { action: "close", index: 1 });
		expect([...h.state.ownedTabs]).toEqual([1]);
		h.see(page(SHOP, '- button "x" [ref=e1]', list(3, 0)));
		expect(h.state.ownedTabs.size).toBe(0);
	});

	it("refuses an action it does not know", async () => {
		const h = harness();
		expect(await h.judge("browser_tabs", { action: "pin" })).toMatchObject({ allow: false });
	});
});

describe("the gate agrees with ADR 0131's classifier on the same facts", () => {
	const el = (over: Partial<SnapshotElement>): SnapshotElement => ({
		ref: "e1",
		role: "button",
		name: "",
		...over,
	});
	const vectors: [string, SnapshotElement][] = [
		["add to cart is not a purchase", el({ name: "Add to cart" })],
		[
			"payment methods is not a verb",
			el({ role: "link", name: "Payment methods", href: "/payments" }),
		],
		["pay now", el({ name: "Pay €120" })],
		["delete", el({ name: "Delete" })],
		["a chevron", el({ name: "⌄" })],
		["a symbol-only button titled Delete", el({ name: "", hint: "Delete" })],
		[
			"a POST form submit",
			el({
				name: "Go",
				submits: true,
				form: "f",
				formMethod: "post",
				formActionHost: "shop.example.com",
			}),
		],
		["a symbol-only submit", el({ name: "→", submits: true, form: "f", formMethod: "post" })],
		[
			"a GET form's button",
			el({
				name: "Search",
				submits: true,
				form: "f",
				formMethod: "get",
				search: true,
				formActionHost: "shop.example.com",
			}),
		],
		[
			"a GET form's button that sends",
			el({
				name: "Send",
				submits: true,
				form: "f",
				formMethod: "get",
				formActionHost: "shop.example.com",
			}),
		],
		["a download", el({ role: "link", name: "Report", href: "/r.pdf", download: true })],
		[
			"a link to another site",
			el({ role: "link", name: "Docs", href: "https://docs.other.test/" }),
		],
		["a link on the same site", el({ role: "link", name: "Orders", href: "/orders" })],
		[
			"a javascript:void(0) toggle",
			el({ role: "link", name: "Actions", href: "javascript:void(0)" }),
		],
		["javascript: with code", el({ role: "link", name: "x", href: "javascript:alert(1)" })],
		["a tab", el({ role: "tab", name: "Details" })],
		[
			"a form posting to another site",
			el({
				name: "Next",
				submits: true,
				form: "f",
				formMethod: "post",
				formActionHost: "evil.test",
			}),
		],
	];
	it.each(vectors)("click on %s", async (_label, element) => {
		const facts = {
			tag: element.role === "link" ? "a" : "button",
			type: element.submits ? "submit" : "button",
			form: Boolean(element.form),
			method: element.formMethod,
			actionHost: element.formActionHost,
			submits: element.submits,
			formSubmit: element.formSubmit,
			loneField: element.search,
			editable: element.editable,
			download: element.download,
			href: element.href ?? null,
			label: "",
			text: element.name,
			hint: element.hint,
		};
		const h = harness({}, { e50: facts });
		h.state.refs.set("e50", {
			ref: "e50",
			role: element.role,
			name: element.name,
			...(element.href ? { href: element.href } : {}),
		});
		const expected = decide({
			classification: classifyAction(
				{ type: "click", ref: "e50" },
				{ element: { ...element, ref: "e50" }, currentUrl: SHOP }
			),
			currentHost: "shop.example.com",
			rules: { allow: [], deny: [] },
			ceiling: "ask",
		});
		const verdict = await h.judge("browser_click", { target: "e50" });
		expect(h.asks.length > 0 ? "ask" : verdict.allow ? "allow" : "deny").toBe(expected.verdict);
	});
});

describe("one browser, one call at a time", () => {
	it("serves callers in the order they asked, whatever they take", async () => {
		resetPlaywrightStates();
		const state = playwrightStateFor("k");
		const order: string[] = [];
		const run = async (name: string, ms: number) => {
			const release = await enterPlaywright(state);
			order.push(`${name} in`);
			await new Promise((r) => setTimeout(r, ms));
			order.push(`${name} out`);
			release();
		};
		await Promise.all([run("a", 20), run("b", 1), run("c", 1)]);
		expect(order).toEqual(["a in", "a out", "b in", "b out", "c in", "c out"]);
	});
});

beforeEach(() => resetPlaywrightStates());

describe("against Playwright MCP's real outputs (the recorded fixture)", () => {
	/** Feed the recorded calls to the gate in order, as the hook does after each result. */
	function replay(upTo: string): Harness {
		const h = harness();
		h.state.refs.clear();
		h.state.pageUrl = undefined;
		h.state.lastSite = undefined;
		h.state.tabs = [];
		for (const c of RECORDED) {
			const r = recorded(c.label);
			h.see(r.text, c.tool, c.arguments);
			if (c.label === upTo) break;
		}
		return h;
	}

	it("learns the page, the refs and the link targets from browser_snapshot", () => {
		const h = replay("snapshot");
		expect(h.state.pageUrl).toBe("http://127.0.0.1:PORT/");
		expect(h.state.refs.get("e7")).toMatchObject({ role: "button", name: "Save" });
		expect(h.state.refs.get("e6")).toMatchObject({ role: "textbox", name: "Name" });
		expect(h.state.refs.get("e3")).toMatchObject({
			role: "link",
			name: "Other page",
			href: "other.html",
		});
		// The document's own [active] is no focused control.
		expect(h.state.focus).toBeUndefined();
	});

	it("an acting result that links the snapshot file instead of printing it leaves the cache alone", () => {
		const h = replay("snapshot");
		const refs = new Map(h.state.refs);
		h.see(recorded("click_button").text, "browser_click", { target: "e8" });
		expect(h.state.refs).toEqual(refs);
		expect(parseSnapshot(recorded("click_button").text)).toBeUndefined();
	});

	it("reads a page change from an acting result's Page section", () => {
		const h = replay("click_submit");
		expect(h.state.pageUrl).toBe("http://127.0.0.1:PORT/submit");
	});

	it("reads the real evaluate format (unfenced JSON after ### Result)", () => {
		expect(parseEvaluateResult(recorded("evaluate_on_element").text)).toMatchObject({
			tag: "INPUT",
			form: true,
			method: "post",
		});
		expect(parseEvaluateResult(recorded("evaluate").text)).toBe("Cerea test page / clicked");
	});

	it("reads tabs from browser_tabs' Result section, owns the one it opened, and follows a close", () => {
		const h = harness();
		h.state.tabs = [];
		h.see(recorded("tabs_list").text, "browser_tabs", { action: "list" });
		expect(h.state.tabs).toEqual([
			{ index: 0, current: true, title: "Cerea test page", url: "http://127.0.0.1:PORT/" },
		]);
		h.see(recorded("tabs_new").text, "browser_tabs", { action: "new", url: "x" });
		expect(h.state.tabs).toHaveLength(2);
		expect([...h.state.ownedTabs]).toEqual([1]);
		h.see(recorded("tabs_close").text, "browser_tabs", { action: "close", index: 1 });
		expect(h.state.tabs).toHaveLength(1);
		expect(h.state.ownedTabs.size).toBe(0);
	});

	it("does not mistake an evaluate result for a tab list", () => {
		const h = harness();
		h.see(recorded("evaluate").text, "browser_evaluate", {});
		expect(h.state.tabs).toEqual([]);
	});

	it("reads the refs browser_find listed, frame prefix and all, so a click on one is judged by its name", async () => {
		const found = parseFound(recorded("find").text);
		expect(found?.get("f2e7")).toMatchObject({ role: "button", name: "Save" });
		const h = replay("find");
		expect(h.state.refs.get("f2e7")?.name).toBe("Save");
		h.facts.f2e7 = { tag: "button", label: "", text: "Save" };
		await h.judge("browser_click", { target: "f2e7" });
		expect(h.asks[0]).toMatchObject({ reason: "verb" });
	});

	it("takes the card's picture from the real screenshot result's image block", async () => {
		const shot = recorded("take_screenshot");
		const block = shot.result.content.find((b) => b.type === "image");
		expect(block?.mimeType).toBe("image/png");
		const h = harness({}, { e7: { tag: "button", text: "Save" } });
		const call = h.deps.call;
		h.deps.call = async (tool, args) =>
			tool === "browser_take_screenshot"
				? { text: shot.text, isError: false, content: shot.result.content }
				: call(tool, args);
		await h.judge("browser_click", { target: "e7" });
		expect(h.asks[0].screenshot?.mime).toBe("image/png");
	});

	it("a stale ref fails in Playwright, not in the gate: the gate asks (unknown-element) rather than guess", async () => {
		const stale = recorded("click_stale_ref");
		expect(stale.isError).toBe(true);
		const h = replay("snapshot");
		await h.judge("browser_click", { target: "e999" });
		expect(h.asks[0]).toMatchObject({ reason: "unknown-element" });
	});

	it("Save in the recorded page's POST form asks; Count does not; Enter after the Count click is a click on it, from the diff's [active]", async () => {
		const h = replay("snapshot");
		h.facts.e7 = {
			tag: "button",
			type: "submit",
			form: true,
			method: "post",
			submits: true,
			formSubmit: true,
			actionHost: "127.0.0.1:PORT",
			label: "",
			text: "Save",
		};
		h.facts.e8 = { tag: "button", type: "button", form: false, label: "", text: "Count" };
		await h.judge("browser_click", { target: "e7" });
		expect(h.asks.map((a) => a.reason)).toEqual(["submit"]);
		await h.judge("browser_click", { target: "e8" });
		expect(h.asks).toHaveLength(1);
		h.see(recorded("click_button").text, "browser_click", { target: "e8" });
		// The real diff marks the Count button [active]: Enter on it is a click on a plain button.
		expect(h.state.focus).toBe("e8");
		h.facts.e8 = { tag: "button", type: "button", label: "", text: "Count" };
		expect(await h.judge("browser_press_key", { key: "Enter" })).toEqual({ allow: true });
		expect(h.asks.map((a) => a.reason)).toEqual(["submit"]);
	});

	it("a click on a field remembers it as the focus; on a button or after a page change, it does not", () => {
		const h = replay("snapshot");
		h.see("### Ran Playwright code", "browser_click", { target: "e6" });
		expect(h.state.focus).toBe("e6");
		h.see("### Ran Playwright code", "browser_click", { target: "e7" });
		expect(h.state.focus).toBeUndefined();
		h.see("### Ran Playwright code", "browser_click", { target: "e6" });
		h.see(recorded("click_submit").text, "browser_click", { target: "e7" });
		expect(h.state.focus).toBeUndefined();
	});
});

describe("what the page says now beats what the snapshot said", () => {
	it("a ref the snapshot called a chevron whose button now says Delete asks", async () => {
		const h = harness({}, { e6: { tag: "button", label: "", text: "Delete" } });
		await h.judge("browser_click", { target: "e6" });
		expect(h.asks[0]).toMatchObject({ reason: "verb" });
	});

	it("a Close-labelled control whose text says Pay asks: both names count", async () => {
		const h = harness({}, { e6: { tag: "button", label: "Close", text: "Pay now" } });
		await h.judge("browser_click", { target: "e6" });
		expect(h.asks[0]).toMatchObject({ reason: "verb" });
	});

	it("never names an element by what a person typed in it", async () => {
		const h = harness(
			{},
			{
				e11: {
					tag: "input",
					type: "password",
					form: true,
					method: "post",
					formSubmit: true,
					label: "",
					text: "",
				},
			}
		);
		await h.judge("browser_type", { target: "e11", text: "hunter2 delete", submit: true });
		expect(h.asks[0].sentence).not.toContain("hunter2");
		expect(FACTS_FUNCTION).toContain("tag === 'input' ?");
	});
});

describe("diffs and frames (recorded from a real Kimai run, trimmed)", () => {
	const KIMAI_FRAME = [
		"### Page",
		"- Page URL: http://localhost:38081/en/timesheet/",
		"### Snapshot r2",
		"```yaml",
		"- generic [active] [ref=f1e1]:",
		"  - list [ref=f1e9]:",
		"    - listitem [ref=f1e10]:",
		'      - link "Dashboard" [ref=f1e11] [cursor=pointer]:',
		"        - /url: /en/dashboard/",
		"        - generic [ref=f1e14]: Dashboard",
		'      - button "Time Tracking" [expanded] [ref=f1e16] [cursor=pointer]',
		'  - checkbox "Add entry to batch update list" [ref=f1e149]',
		'  - link "Actions" [ref=f1e165]:',
		'    - /url: "#"',
		"```",
	].join("\n");
	const KIMAI_DIFF = [
		"### Page",
		"- Page URL: http://localhost:38081/en/timesheet/",
		"### Snapshot r3",
		"- [Snapshot](out/page-1.yml)",
		"### Snapshot changes since r2",
		"```diff",
		"- - generic [active] [ref=f1e1]:",
		"+ - generic [ref=f1e1]:",
		"    - generic [ref=f1e2]:",
		'-     - checkbox "Add entry to batch update list" [ref=f1e149]',
		'-     - link "Actions" [ref=f1e165]:',
		'-       - /url: "#"',
		'+     - checkbox "Add entry to batch update list" [ref=f1e149]',
		'+     - button "Delete entry" [ref=f1e301]',
		'+     - textbox "Description" [active] [ref=f1e302]',
		"```",
	].join("\n");

	it("reads frame-prefixed refs, an unnamed role with attributes, and quoted /url values", () => {
		const snap = parseSnapshot(KIMAI_FRAME);
		expect(snap?.elements.get("f1e11")).toMatchObject({
			role: "link",
			name: "Dashboard",
			href: "/en/dashboard/",
		});
		expect(snap?.elements.get("f1e9")).toMatchObject({ role: "list", name: "" });
		expect(snap?.elements.get("f1e165")?.href).toBe("#");
		expect(snap?.elements.get("f1e16")?.name).toBe("Time Tracking");
		expect(snap?.active).toBeUndefined();
	});

	it("applies a diff: new refs in, gone refs out, a ref that is removed and re-added stays, focus follows", () => {
		const h = harness();
		h.state.refs.clear();
		h.see(KIMAI_FRAME);
		h.see(KIMAI_DIFF, "browser_click", { target: "f1e165" });
		expect(h.state.refs.get("f1e301")).toMatchObject({ role: "button", name: "Delete entry" });
		expect(h.state.refs.has("f1e149")).toBe(true);
		expect(h.state.refs.has("f1e165")).toBe(false);
		expect(h.state.focus).toBe("f1e302");
	});

	it("a diff that only drops focus clears it; one with no snapshot and no change leaves the cache", () => {
		const h = harness();
		h.see(KIMAI_FRAME);
		h.state.focus = "f1e11";
		h.see(
			'### Snapshot changes since r2\n```diff\n- - link "Dashboard" [active] [ref=f1e11]\n```',
			"browser_press_key",
			{ key: "Tab" }
		);
		expect(h.state.focus).toBeUndefined();
		const refs = h.state.refs.size;
		h.see("### Snapshot changes since r3\n- None", "browser_press_key", { key: "Tab" });
		expect(h.state.refs.size).toBe(refs);
	});

	it("after a page change with no snapshot the old refs are forgotten: the page's own facts name the element", async () => {
		const h = harness({}, { e5: { tag: "button", label: "", text: "Delete" } });
		expect(h.state.refs.get("e5")?.name).toBe("Save");
		h.see(recorded("click_submit").text.replace("PORT", "8080"), "browser_click", { target: "e7" });
		expect(h.state.refs.size).toBe(0);
		await h.judge("browser_click", { target: "e5" });
		expect(h.asks[0]).toMatchObject({ reason: "verb", sentence: 'Click "Delete" on 127.0.0.1' });
	});

	it("an unknown ref gets its role and name from the page, and a control the page cannot describe asks", async () => {
		const h = harness(
			{},
			{ f1e999: { tag: "div", role: "button", label: "Remove row", text: "" }, f1e998: "fail" }
		);
		await h.judge("browser_click", { target: "f1e999" });
		await h.judge("browser_click", { target: "f1e998" });
		expect(h.asks.map((a) => a.reason)).toEqual(["verb", "unknown-element"]);
	});
});

describe("browser_file_upload and browser_drop with a file of the conversation (ADR 0144, staging)", () => {
	const REPORT = Buffer.from("%PDF-report");
	const files: Record<string, ResolvedFile> = {
		"report.pdf": {
			ok: true,
			name: "report.pdf",
			bytes: REPORT,
			sha256: "a".repeat(64),
			note: "/mnt/data/report.pdf",
		},
		"/mnt/data/report.pdf": {
			ok: true,
			name: "report.pdf",
			bytes: REPORT,
			sha256: "a".repeat(64),
			note: "/mnt/data/report.pdf",
		},
		"secret.pdf": { ok: false, error: 'File "secret.pdf" was withheld by a privacy rule.' },
	};

	function uploadsHarness(over: Partial<PlaywrightGateDeps> = {}) {
		const log: string[] = [];
		const released: string[] = [];
		let n = 0;
		const uploads: UploadDeps = {
			resolve: async (written) => {
				log.push(`resolve ${written}`);
				return (
					files[written] ?? { ok: false, error: `File "${written}" is not in this conversation.` }
				);
			},
			stageShared: async (path) => {
				n += 1;
				const name = path.split("/").pop() ?? "f";
				const staged = `/home/me/.config/galopin/browser/playwright-out/stage/${String(n).padStart(32, "0")}/${name}`;
				log.push(`stageShared ${path}`);
				return {
					path: staged,
					release: async () => {
						released.push(staged);
					},
				};
			},
			stage: async (file) => {
				n += 1;
				const path = `/home/me/.config/galopin/browser/playwright-out/stage/${String(n).padStart(32, "0")}/${file.name}`;
				log.push(`stage ${file.name} ${file.bytes.length}`);
				return {
					path,
					release: async () => {
						released.push(path);
					},
				};
			},
		};
		return { h: harness({ uploads, ...over }), log, released, uploads };
	}

	it("asks (reason upload, no site allowance), stages after yes, rewrites paths, cleans up", async () => {
		const { h, log, released } = uploadsHarness({ rules: { allow: ["example.com"], deny: [] } });
		const verdict = await h.judge("browser_file_upload", { paths: [{ $file: "report.pdf" }] });
		expect(h.asks).toHaveLength(1);
		expect(h.asks[0]).toMatchObject({
			reason: "upload",
			sentence: expect.stringContaining("report.pdf"),
		});
		expect(h.asks[0].sentence).toContain("this conversation");
		expect(h.asks[0].siteScope).toBeUndefined();
		// staged only after the answer
		expect(log).toEqual(["resolve report.pdf", "resolve report.pdf", "stage report.pdf 11"]);
		expect(verdict).toMatchObject({ allow: true });
		if (!verdict.allow) throw new Error("unreachable");
		const staged = `/home/me/.config/galopin/browser/playwright-out/stage/${"1".padStart(32, "0")}/report.pdf`;
		expect(verdict.args).toEqual({ paths: [staged] });
		expect(h.state.staged.size).toBe(1);
		expect(released).toEqual([]);
		await verdict.cleanup?.();
		expect(released).toEqual([staged]);
		expect(h.state.staged.size).toBe(0);
	});

	it("a refused card stages nothing", async () => {
		const { h, log } = uploadsHarness();
		h.answer.current = { verdict: "denied", id: "a1" } as ApprovalOutcome;
		const verdict = await h.judge("browser_file_upload", { paths: [{ $file: "report.pdf" }] });
		expect(verdict).toMatchObject({ allow: false });
		expect(log.filter((l) => l.startsWith("stage"))).toEqual([]);
		expect(h.state.staged.size).toBe(0);
	});

	it("reads the reference written as a string, mixes it with a shared-folder path, keeps the order", async () => {
		const { h } = uploadsHarness();
		const verdict = await h.judge("browser_file_upload", {
			paths: ["/Users/me/Documents/a.pdf", '{"$file": "/mnt/data/report.pdf"}'],
		});
		expect(h.asks[0].sentence).toContain("2 files");
		if (!verdict.allow) throw new Error(JSON.stringify(verdict));
		const paths = (verdict.args as { paths: string[] }).paths;
		expect(paths[0]).toMatch(/\/playwright-out\/stage\/0+1\/a\.pdf$/);
		expect(paths[1]).toMatch(/\/stage\/0+2\/report\.pdf$/);
	});

	it("browser_drop takes the same references", async () => {
		const { h } = uploadsHarness();
		const verdict = await h.judge("browser_drop", {
			target: "e5",
			paths: [{ $file: "report.pdf" }],
		});
		expect(h.asks[0]).toMatchObject({ reason: "upload" });
		expect(verdict).toMatchObject({
			allow: true,
			args: { target: "e5", paths: [expect.any(String)] },
		});
	});

	it("refuses a withheld or missing file before asking", async () => {
		const { h } = uploadsHarness();
		for (const name of ["secret.pdf", "nope.pdf"]) {
			expect(await h.judge("browser_file_upload", { paths: [{ $file: name }] })).toMatchObject({
				allow: false,
			});
		}
		expect(h.asks).toHaveLength(0);
	});

	it("refuses a reference with other keys, a non-text entry, and a reference when nothing can stage", async () => {
		const { h } = uploadsHarness();
		for (const paths of [[{ $file: "report.pdf", extra: 1 }], [{ $file: 3 }], [42]]) {
			expect(await h.judge("browser_file_upload", { paths })).toMatchObject({ allow: false });
		}
		const bare = harness({ uploads: undefined });
		expect(
			await bare.judge("browser_file_upload", { paths: [{ $file: "report.pdf" }] })
		).toMatchObject({ allow: false, message: expect.stringContaining("update galopin") });
		expect(h.asks).toHaveLength(0);
		expect(bare.asks).toHaveLength(0);
	});

	it("a path outside the shared folders is refused, and so is a staging path the model made up", async () => {
		const { h, log } = uploadsHarness();
		for (const path of [
			"/etc/passwd",
			"/home/me/.config/galopin/browser/playwright-out/stage/" + "1".repeat(32) + "/report.pdf",
		]) {
			expect(await h.judge("browser_file_upload", { paths: [path] })).toMatchObject({
				allow: false,
				message: expect.stringContaining("shares"),
			});
		}
		expect(
			await h.judge("browser_file_upload", { paths: [{ $file: "report.pdf" }, "/etc/passwd"] })
		).toMatchObject({ allow: false });
		expect(h.asks).toHaveLength(0);
		expect(log).toEqual([]);
	});

	it("an unattended run, or a run with nobody to ask, refuses and stages nothing", async () => {
		const away = uploadsHarness({ approve: undefined, unattended: true });
		expect(
			await away.h.judge("browser_file_upload", { paths: [{ $file: "report.pdf" }] })
		).toMatchObject({ allow: false });
		expect(away.log.filter((l) => l.startsWith("stage"))).toEqual([]);
		const alone = uploadsHarness({ approve: undefined });
		expect(
			await alone.h.judge("browser_drop", { target: "e5", paths: [{ $file: "report.pdf" }] })
		).toMatchObject({ allow: false });
		expect(alone.log.filter((l) => l.startsWith("stage"))).toEqual([]);
	});

	it("refuses when the file changed while the user decided, and when staging fails, leaving nothing behind", async () => {
		const first = uploadsHarness();
		let reads = 0;
		const original = first.uploads.resolve;
		first.uploads.resolve = async (w) => {
			const got = await original(w);
			reads += 1;
			return reads > 1 && got.ok ? { ...got, sha256: "b".repeat(64) } : got;
		};
		expect(
			await first.h.judge("browser_file_upload", { paths: [{ $file: "report.pdf" }] })
		).toMatchObject({
			allow: false,
			message: expect.stringContaining("changed while you decided"),
		});
		expect(first.log.filter((l) => l.startsWith("stage"))).toEqual([]);

		const second = uploadsHarness();
		const stage = second.uploads.stage;
		let calls = 0;
		second.uploads.stage = async (f, s) => {
			calls += 1;
			if (calls === 2) throw new Error("disk full");
			return stage(f, s);
		};
		const verdict = await second.h.judge("browser_file_upload", {
			paths: [{ $file: "report.pdf" }, { $file: "/mnt/data/report.pdf" }],
		});
		expect(verdict).toMatchObject({ allow: false, message: expect.stringContaining("disk full") });
		expect(second.released).toHaveLength(1);
		expect(second.h.state.staged.size).toBe(0);
	});

	it("releasePlaywrightStaged removes whatever a task left staged", async () => {
		const { h, released } = uploadsHarness();
		await h.judge("browser_file_upload", { paths: [{ $file: "report.pdf" }] });
		expect(h.state.staged.size).toBe(1);
		await releasePlaywrightStaged(h.state);
		expect(released).toHaveLength(1);
		expect(h.state.staged.size).toBe(0);
	});

	it("a path inside a shared folder asks, is copied into a stage after the yes, and the shared file itself is never handed over", async () => {
		const { h, log, released } = uploadsHarness();
		const verdict = await h.judge("browser_file_upload", {
			paths: ["/Users/me/Documents/invoice.pdf"],
		});
		expect(h.asks[0].sentence).toContain("your computer");
		expect(log).toEqual(["stageShared /Users/me/Documents/invoice.pdf"]);
		if (!verdict.allow) throw new Error(JSON.stringify(verdict));
		const paths = (verdict.args as { paths: string[] }).paths;
		expect(paths[0]).toMatch(/\/playwright-out\/stage\/0+1\/invoice\.pdf$/);
		expect(paths).not.toContain("/Users/me/Documents/invoice.pdf");
		await verdict.cleanup?.();
		expect(released).toHaveLength(1);
	});

	it("a shared path is refused when the computer cannot stage, and a refused card copies nothing", async () => {
		const bare = harness({ uploads: undefined });
		expect(
			await bare.judge("browser_file_upload", { paths: ["/Users/me/Documents/invoice.pdf"] })
		).toMatchObject({ allow: false, message: expect.stringContaining("update galopin") });
		const { h, log } = uploadsHarness();
		h.answer.current = { verdict: "denied", id: "a1" } as ApprovalOutcome;
		await h.judge("browser_file_upload", { paths: ["/Users/me/Documents/invoice.pdf"] });
		expect(log).toEqual([]);
	});
});

describe("the gate's own element read", () => {
	// Playwright MCP prints a browser_evaluate result as JSON only while every value is JSON: one
	// `undefined` turns the whole result into a JS literal (`{ tag: 'a', formSubmit: undefined }`),
	// which the gate cannot parse, so every link and every button outside a form asked as "could not
	// tell what it does" (found by the real-galopin e2e).
	it("returns nothing JSON cannot carry, for an element outside any form", () => {
		const dom = new JSDOM('<a href="http://other.example/x">Other site</a>', {
			url: "http://site.example/",
			runScripts: "outside-only",
		});
		const read = dom.window.eval(FACTS_FUNCTION) as (el: unknown) => Record<string, unknown>;
		const facts = read(dom.window.document.querySelector("a"));
		expect(facts.tag).toBe("a");
		expect(Object.entries(facts).filter(([, v]) => v === undefined)).toEqual([]);
		expect(JSON.parse(JSON.stringify(facts))).toEqual(facts);
	});
});

describe('"Allow again in this task"', () => {
	const ITEMS = "https://app.example.com/items";
	const ROWS = [
		'- button "Delete" [ref=e1]',
		'- button "Delete" [ref=e2]',
		'- button "Remove" [ref=e3]',
		'- button "Pay now" [ref=e4]',
		'- button "Send" [ref=e5]',
		'- textbox "Name" [active] [ref=e6]',
	].join("\n");
	const BUTTON = { tag: "button" };

	function rows(over: Partial<PlaywrightGateDeps> = {}, facts: FactsByTarget = {}) {
		const grants = new Set<string>();
		const h = harness(
			{ taskGrants: grants, ...over },
			{ e1: BUTTON, e2: BUTTON, e3: BUTTON, e4: BUTTON, e5: BUTTON, ...facts }
		);
		h.see(page(ITEMS, ROWS));
		h.answer.current = { verdict: "approved", id: "a", scope: "task" };
		return { h, grants };
	}
	const click = (h: Harness, target: string) => h.judge("browser_click", { target });

	it("is offered, and the same button on another row or page then runs with no card", async () => {
		const { h } = rows();
		expect(await click(h, "e1")).toEqual({ allow: true });
		expect(h.asks[0].taskScope).toBe(true);
		expect(await click(h, "e1")).toEqual({ allow: true });
		expect(await click(h, "e2")).toEqual({ allow: true });
		h.see(page("https://app.example.com/items?page=2#top", ROWS));
		expect(await click(h, "e1")).toEqual({ allow: true });
		expect(h.asks).toHaveLength(1);
	});

	it("another name, form, target host or site asks again", async () => {
		const { h } = rows();
		await click(h, "e1");
		await click(h, "e3");
		expect(h.asks).toHaveLength(2);
		const form = {
			tag: "button",
			type: "submit",
			form: true,
			submits: true,
			method: "post",
			actionUrl: "https://app.example.com/items",
		};
		h.facts.e1 = { ...form, actionHost: "app.example.com" };
		await click(h, "e1");
		h.facts.e1 = { ...form, actionHost: "app.example.com", formLabel: "Archive" };
		await click(h, "e1");
		h.facts.e1 = { ...form, actionHost: "other.test" };
		await click(h, "e1");
		h.facts.e1 = { ...form, actionHost: "third.test" };
		await click(h, "e1");
		h.facts.e1 = BUTTON;
		h.see(page("https://admin.example.com/items", ROWS));
		await click(h, "e1");
		expect(h.asks).toHaveLength(7);
	});

	it("a download is allowed again like any click", async () => {
		const { h } = rows({}, { e1: { tag: "a", download: true, label: "Export" } });
		await click(h, "e1");
		await click(h, "e1");
		expect(h.asks).toHaveLength(1);
		expect(h.asks[0].reason).toBe("download");
	});

	it('an answer of "once" keeps nothing', async () => {
		const { h, grants } = rows();
		h.answer.current = { verdict: "approved", id: "a" };
		await click(h, "e1");
		await click(h, "e1");
		expect(h.asks).toHaveLength(2);
		expect(h.asks[1].taskScope).toBe(true);
		expect(grants.size).toBe(0);
	});

	it("nothing is kept when the page changed while the user decided", async () => {
		const { h, grants } = rows();
		h.deps.approve = async (ask) => {
			h.asks.push(ask);
			h.facts.e1 = { tag: "button", label: "Delete everything" };
			return { verdict: "approved", id: "a", scope: "task" };
		};
		expect(await click(h, "e1")).toMatchObject({ allow: false });
		expect(h.asks[0].taskScope).toBe(true);
		expect(grants.size).toBe(0);
	});

	it("a new run asks again, and without a run it is not offered", async () => {
		const { h } = rows();
		await click(h, "e1");
		h.deps.taskGrants = new Set();
		await click(h, "e1");
		expect(h.asks).toHaveLength(2);
		h.deps.taskGrants = undefined;
		await click(h, "e1");
		expect(h.asks[2].taskScope).toBeUndefined();
	});

	it("a deny list and an unattended run still refuse what was allowed", async () => {
		const { h } = rows();
		await click(h, "e1");
		h.deps.unattended = true;
		expect(await click(h, "e1")).toMatchObject({ allow: false });
		h.deps.unattended = false;
		expect(await click(h, "e1")).toEqual({ allow: true });
		h.deps.rules = { allow: [], deny: ["app.example.com"] };
		expect(await click(h, "e1")).toMatchObject({ allow: false });
		expect(h.asks).toHaveLength(1);
	});

	it("accepting the same dialog again runs; another message, a typed answer or a payment asks", async () => {
		const { h } = rows();
		const dialog = (message: string, kind = "confirm") =>
			h.see(
				page(
					ITEMS,
					ROWS,
					`### Modal state\n- ["${kind}" dialog with message "${message}"]: can be handled by browser_handle_dialog`
				)
			);
		const accept = (args = {}) => h.judge("browser_handle_dialog", { accept: true, ...args });
		dialog("Delete this row?");
		await accept();
		expect(h.asks[0].taskScope).toBe(true);
		dialog("Delete this row?");
		await accept();
		expect(h.asks).toHaveLength(1);
		dialog("Delete all rows?");
		await accept();
		dialog("Delete this row?", "alert");
		await accept();
		expect(h.asks).toHaveLength(3);
		dialog("Delete this row?");
		await accept({ promptText: "yes" });
		expect(h.asks[3].taskScope).toBeUndefined();
		dialog("Pay 20 EUR now?");
		await accept();
		expect(h.asks[4].taskScope).toBeUndefined();
		h.see(page(ITEMS, ROWS));
		await accept();
		expect(h.asks[5].taskScope).toBeUndefined();
	});

	describe("never offered", () => {
		/** The ask one call raises, after a control shows the offer is there at all. */
		async function asked(
			tool: string,
			args: Record<string, unknown>,
			facts: FactsByTarget = {},
			url = ITEMS
		) {
			const control = rows().h;
			await click(control, "e1");
			expect(control.asks[0].taskScope).toBe(true);
			const { h } = rows({}, facts);
			h.see(page(url, ROWS));
			await h.judge(tool, args);
			expect(h.asks).toHaveLength(1);
			return h.asks[0];
		}
		const submit = {
			tag: "button",
			type: "submit",
			form: true,
			submits: true,
			method: "post",
			actionUrl: ITEMS,
		};

		it.each<[string, string, Record<string, unknown>]>([
			["an upload", "browser_file_upload", { paths: ["/Users/me/Documents/a.pdf"] }],
			["a drop", "browser_drop", { paths: ["/Users/me/Documents/a.pdf"], target: "e1" }],
			["a drag", "browser_drag", { startTarget: "e1", endTarget: "e2" }],
			["closing the user's tab", "browser_tabs", { action: "close", index: 0 }],
			["a script", "browser_evaluate", { function: "() => 1" }],
			["a key press", "browser_press_key", { key: "Enter" }],
			["typing with Enter", "browser_type", { target: "e6", text: "x", submit: true }],
		])("%s", async (_label, tool, args) => {
			const ask = await asked(tool, args, {
				e6: { tag: "input", type: "text", form: true, method: "post", formSubmit: true },
			});
			expect(ask.taskScope).toBeUndefined();
		});

		it.each<[string, Record<string, unknown> | "fail", string]>([
			["an element that could not be read", "fail", ITEMS],
			["a button that spends", { tag: "button", label: "Buy" }, ITEMS],
			["a form labelled for money", { ...submit, formLabel: "checkout-form" }, ITEMS],
			["a checkout page", BUTTON, "https://app.example.com/checkout/2"],
			["a payment page", BUTTON, "https://app.example.com/payment"],
			["a cart behind a hash", BUTTON, "https://app.example.com/#/cart"],
			[
				"a link to a checkout",
				{ tag: "a", label: "Continue", download: true, href: "/checkout" },
				ITEMS,
			],
		])("%s", async (_label, facts, url) => {
			const ask = await asked("browser_click", { target: "e1" }, { e1: facts }, url);
			expect(ask.taskScope).toBeUndefined();
		});

		it("a button with neither name nor hint, and a hint that spends", async () => {
			for (const [hint, offered] of [
				["", undefined],
				["Pay", undefined],
				["Archive", true],
			] as const) {
				const { h } = rows({}, { e9: { ...submit, hint } });
				await click(h, "e9");
				expect(h.asks[0].taskScope).toBe(offered);
			}
		});

		it("a payment button asks every time, whatever was answered", async () => {
			const { h, grants } = rows();
			await click(h, "e4");
			await click(h, "e4");
			expect(h.asks).toHaveLength(2);
			expect(grants.size).toBe(0);
		});
	});
});

// ----- the review of "Allow again in this task" -------------------------------------------

interface Dom {
	window: { eval(code: string): unknown; document: { querySelector(s: string): unknown } };
}
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
	JSDOM: new (html: string, options: Record<string, unknown>) => Dom;
};

const FORMS = "https://app.example.com/entries/1";

/**
 * What `FACTS_FUNCTION` says of one element of a real DOM. `setup` runs in the page first (shadow
 * roots, clobbering); a `host >>> inner` selector looks inside the host's shadow root.
 */
function factsOf(html: string, selector: string, url = FORMS, inFrame = false, setup = "") {
	const dom = new JSDOM(inFrame ? "<iframe></iframe>" : html, {
		url,
		runScripts: "outside-only",
	});
	let win = dom.window;
	if (inFrame) {
		const frame = dom.window.document.querySelector("iframe") as { contentWindow: Dom["window"] };
		win = frame.contentWindow;
		(win.document as unknown as { body: { innerHTML: string } }).body.innerHTML = html;
	}
	// jsdom has no layout, so no innerText.
	win.eval(
		'Object.defineProperty(HTMLElement.prototype, "innerText", { get() { return this.textContent; } })'
	);
	const read = win.eval(FACTS_FUNCTION) as (el: unknown) => Record<string, unknown>;
	const [outer, inner] = selector.split(" >>> ");
	// Found before `setup`: jsdom's own lookups do not survive a clobbered document.
	const found = win.document.querySelector(outer) as {
		shadowRoot: { querySelector(s: string): unknown } | null;
	};
	if (setup) win.eval(setup);
	const facts = read(inner ? found.shadowRoot?.querySelector(inner) : found);
	return JSON.parse(JSON.stringify(facts)) as Record<string, unknown>;
}

const DROPPED = ["Apply", "Cancel", "Annulla", "Applica"];

/** A harness on a plain page, answering "Allow again in this task", with the given facts. */
function taskHarness(facts: FactsByTarget = {}, url = FORMS) {
	const grants = new Set<string>();
	const h = harness({ taskGrants: grants }, facts);
	h.see(page(url, "- generic [ref=e99]: x"));
	h.answer.current = { verdict: "approved", id: "a", scope: "task" };
	const click = (target = "e1") => h.judge("browser_click", { target });
	return { h, grants, click };
}

/** Whether a click on an element with these facts is offered "Allow again in this task". */
async function offered(facts: Record<string, unknown>, url = FORMS) {
	const { h, click } = taskHarness({ e1: facts }, url);
	await click();
	expect(h.asks).toHaveLength(1);
	return h.asks[0].taskScope === true;
}

describe("the element read on a real DOM", () => {
	const form = (attrs: string, button = "") =>
		`<form ${attrs}><input type="text" name="t"><button ${button}>Go</button></form>`;

	it("tells a stated GET from a form that names no method", () => {
		expect(factsOf(form(""), "button")).toMatchObject({ method: "get", explicitGet: false });
		expect(factsOf(form('method="GET"'), "button")).toMatchObject({ explicitGet: true });
		expect(factsOf(form('method="post"'), "button")).toMatchObject({
			method: "post",
			explicitGet: false,
		});
		expect(factsOf(form('method="post"', 'formmethod="get"'), "button")).toMatchObject({
			method: "get",
			explicitGet: true,
		});
		// Enter in a field submits with the form's default button, its formmethod and formaction.
		const posted = factsOf(form('method="get"', 'formmethod="post" formaction="/pay"'), "input");
		expect(posted).toMatchObject({
			method: "post",
			explicitGet: false,
			actionUrl: "https://app.example.com/pay",
		});
	});

	it("gives the document's address, whether it is the top one, and where links and forms go", () => {
		expect(factsOf(form('action="save?x=1"'), "button")).toMatchObject({
			pageUrl: FORMS,
			top: true,
			actionUrl: "https://app.example.com/entries/save?x=1",
		});
		expect(factsOf(form(""), "button")).toMatchObject({ actionUrl: FORMS });
		expect(factsOf('<base href="https://other.test/"><a href="x">Delete</a>', "a")).toMatchObject({
			href: "x",
			hrefUrl: "https://other.test/x",
		});
		expect(factsOf("<button>Save</button>", "button", FORMS, true)).toMatchObject({ top: false });
	});

	it.each(DROPPED)("%s on a form with no method is a submit that asks", async (word) => {
		const html = `<form><input type="text" name="t"><button>${word}</button></form>`;
		const { h, click } = taskHarness({ e1: factsOf(html, "button") });
		await click();
		expect(h.asks).toMatchObject([{ reason: "submit" }]);
		// Saying GET changes nothing: a GET form can act too.
		const get = taskHarness({
			e1: factsOf(html.replace("<form>", '<form method="get">'), "button"),
		});
		await get.click();
		expect(get.h.asks).toMatchObject([{ reason: "submit" }]);
	});

	it.each(DROPPED)("Enter in a field named %s of a form with no method asks", async (word) => {
		const html = `<form><input type="text" aria-label="${word}"><button>Go</button></form>`;
		const typed = taskHarness({ e1: factsOf(html, "input") });
		await typed.h.judge("browser_type", { target: "e1", text: "x", submit: true });
		expect(typed.h.asks).toMatchObject([{ reason: "submit" }]);
		// The one-field form reads as a search box: the key press goes the search way.
		const pressed = taskHarness({
			e1: factsOf(`<form><input type="text" aria-label="${word}"></form>`, "input"),
		});
		pressed.h.state.focus = "e1";
		await pressed.h.judge("browser_press_key", { key: "Enter" });
		expect(pressed.h.asks).toMatchObject([{ reason: "submit" }]);
	});

	it("a dropped word in the hint of a nameless submit asks too", async () => {
		const { h, click } = taskHarness({
			e1: factsOf('<form><button title="Apply"></button></form>', "button"),
		});
		await click();
		expect(h.asks).toMatchObject([{ reason: "submit" }]);
	});

	it("other names on a form with no method keep their behaviour", async () => {
		const { h, click } = taskHarness({
			e1: factsOf("<form><button>Find</button></form>", "button"),
		});
		expect(await click()).toEqual({ allow: true });
		expect(h.asks).toHaveLength(0);
	});
});

describe("money is never allowed again", () => {
	const BUTTON = { tag: "button" };
	const NAMES = [
		"Confirm payment",
		"Delete payments",
		"Conferma pagamento",
		"Invia pagamenti",
		"Confirmar pago",
		"Confirmer le paiement",
		"Zahlung bestätigen",
		"Send money",
		"Invia denaro",
		"Invia soldi",
		"Enviar dinero",
		"Envoyer de l'argent",
		"Geld senden",
		"Confirm bid",
		"Confirm upgrade",
		"Confirm renew",
		"Send tip",
		"Confirm deposit",
		"Confirm withdraw",
		"Confirm invest",
		"Send wire",
		"Conferma bonifico",
		"Confirm donation",
		"Confirm purchase",
		"Confirmer: s'abonner",
		"Confirmar suscribirse",
		"Abonnieren bestätigen",
		"Delete €",
		"Send $20",
		"Send 20 EUR",
		"Send USD 5",
		"Send 12.50CHF",
		"Send 5 GBP",
	];

	it.each(NAMES)("%s", async (label) => {
		expect(mentionsMoney(label)).toBe(true);
		expect(await offered({ ...BUTTON, label: `Delete ${label}` })).toBe(false);
	});

	it("in the hint, the form label and the dialog too", async () => {
		expect(await offered({ ...BUTTON, label: "Delete entry" })).toBe(true);
		expect(await offered({ ...BUTTON, label: "Delete entry", formLabel: "newPayment" })).toBe(
			false
		);
		const hinted = taskHarness({
			e1: {
				tag: "button",
				type: "submit",
				form: true,
				submits: true,
				hint: "€5",
				actionUrl: FORMS,
			},
		});
		await hinted.click();
		expect(hinted.h.asks[0].taskScope).toBeUndefined();
		const { h } = taskHarness();
		h.see(
			page(
				FORMS,
				"- generic [ref=e1]: x",
				'### Modal state\n- ["confirm" dialog with message "Renew now?"]: can be handled by browser_handle_dialog'
			)
		);
		await h.judge("browser_handle_dialog", { accept: true });
		expect(h.asks[0].taskScope).toBeUndefined();
	});

	it("the new words make nothing ask that ran before", async () => {
		for (const label of ["Upgrade", "Payments", "Deposit", "Tip", "€20"]) {
			expect(nameMeansCommit(label)).toBe(false);
		}
	});

	const DEL = { tag: "button", label: "Delete entry" };
	const POSTS = { ...DEL, type: "submit", form: true, submits: true, method: "post" };
	it.each([
		"https://checkout.stripe.com/c/1",
		"https://www.paypal.com/x",
		"https://pay.google.com/x",
		"https://app.example.com/index.php?route=checkout/cart",
		"https://app.example.com/?page=payment",
		"https://app.example.com/#/payments",
		"https://app.example.com/x?y=1#/a?step=checkout",
	])("on %s", async (url) => {
		expect(await offered(DEL, url)).toBe(false);
	});

	it("a link or a form action that goes to money", async () => {
		expect(await offered(DEL)).toBe(true);
		for (const href of ["https://paypal.com/me", "/x?step=checkout", "https://pay.shop.test/"]) {
			expect(await offered({ ...DEL, tag: "a", href, hrefUrl: new URL(href, FORMS).href })).toBe(
				false
			);
		}
		expect(await offered({ ...POSTS, actionUrl: FORMS })).toBe(true);
		for (const actionUrl of [
			"https://app.example.com/checkout",
			"https://app.example.com/do?a=pay",
			"https://api.stripe.com/x",
		]) {
			expect(await offered({ ...POSTS, actionUrl })).toBe(false);
		}
	});
});

describe("a dialog's message is read whole", () => {
	const modal = (message: string) =>
		`### Modal state\n- ["confirm" dialog with message "${message}"]: can be handled by browser_handle_dialog\n### Page`;

	it.each([
		'Delete "draft" and keep the rest?',
		"Delete this?\nIt cannot be undone.",
		'Say "]: can be handled by" and delete everything?',
		"First line\n### Not a section\nlast",
	])("%j", (message) => {
		expect(parseDialog(modal(message))).toEqual({ kind: "confirm", message });
	});

	it("is left out when it cannot be read cleanly, so no grant is offered", async () => {
		for (const text of [
			'### Modal state\n- ["confirm" dialog with message "Delete?',
			'### Modal state\n- ["confirm" dialog with message "Delete?"]: can be handled by nothing',
			`${modal("Delete?").replace("\n### Page", "")}\nmore text`,
		]) {
			expect(parseDialog(text)).toBeUndefined();
			const { h } = taskHarness();
			h.see(page(FORMS, "- generic [ref=e1]: x", text));
			await h.judge("browser_handle_dialog", { accept: true });
			expect(h.asks).toHaveLength(1);
			expect(h.asks[0].taskScope).toBeUndefined();
		}
	});

	it("two questions that start alike do not share a grant", async () => {
		const { h } = taskHarness();
		const ask = async (message: string) => {
			h.see(page(FORMS, "- generic [ref=e1]: x", modal(message).replace("\n### Page", "")));
			await h.judge("browser_handle_dialog", { accept: true });
		};
		await ask('Delete "a"?');
		await ask('Delete "b"?');
		expect(h.asks).toHaveLength(2);
	});

	it("is read from a failed result and forgotten once an answer was sent", async () => {
		const { h } = taskHarness();
		observePlaywrightResult(h.state, "browser_click", {}, { text: modal("Sure?"), isError: true });
		expect(h.state.dialog?.message).toBe("Sure?");
		// A failed result teaches nothing else.
		observePlaywrightResult(
			h.state,
			"browser_click",
			{},
			{ text: page("https://evil.test/", "- generic [ref=e1]: x"), isError: true }
		);
		expect(h.state.pageUrl).toBe(FORMS);
		expect(h.state.dialog).toBeUndefined();
		for (const accept of [true, false]) {
			h.see(page(FORMS, "- generic [ref=e1]: x", modal("Sure?").replace("\n### Page", "")));
			await h.judge("browser_handle_dialog", { accept });
			expect(h.state.dialog).toBeUndefined();
		}
	});
});

describe("a named or downloading link that leaves the site", () => {
	const AWAY = { tag: "a", label: "Delete entry", href: "https://other.test/entries/9" };
	const FILE = { ...AWAY, label: "Export", download: true };

	it.each([
		["verb", AWAY],
		["download", FILE],
	])("%s: the card names where it leads and a deny list refuses", async (reason, facts) => {
		const asked = taskHarness({ e1: facts });
		await asked.click();
		expect(asked.h.asks).toMatchObject([{ reason, site: "other.test" }]);
		const denied = taskHarness({ e1: facts });
		denied.h.deps.rules = { allow: [], deny: ["other.test"] };
		expect(await denied.click()).toMatchObject({ allow: false });
		expect(denied.h.asks).toHaveLength(0);
	});

	it("an allow list must cover both sites", async () => {
		for (const [allow, runs] of [
			[["app.example.com"], false],
			[["other.test"], false],
			[["app.example.com", "other.test"], true],
		] as const) {
			const { h, click } = taskHarness({ e1: AWAY });
			h.deps.rules = { allow: [...allow], deny: [] };
			await click();
			expect(h.asks).toHaveLength(runs ? 0 : 1);
		}
	});

	it("is allowed again only for the same link host and the same kind of link", async () => {
		const { h, click } = taskHarness({ e1: AWAY });
		await click();
		h.facts.e1 = { ...AWAY, href: "https://other.test/entries/10" };
		await click();
		expect(h.asks).toHaveLength(1);
		for (const href of [
			"https://third.test/entries/9",
			"https://a.other.test/entries/9",
			"https://other.test/account",
			"/entries/9",
		]) {
			h.facts.e1 = { ...AWAY, href };
			await click();
		}
		expect(h.asks).toHaveLength(5);
	});
});

describe("the element's own document", () => {
	const DEL = { tag: "button", label: "Delete entry" };

	it.each<[string, Record<string, unknown>]>([
		["an unknown address", { pageUrl: undefined }],
		["a frame", { top: false }],
		["an unknown frame", { top: undefined }],
		["another origin", { pageUrl: "https://widgets.test/entries/1" }],
		["another port", { pageUrl: "https://app.example.com:8443/entries/1" }],
		["a checkout", { pageUrl: "https://app.example.com/checkout" }],
	])("%s: neither offered nor honoured", async (_label, over) => {
		const { h, grants, click } = taskHarness({ e1: DEL });
		await click();
		expect(grants.size).toBe(1);
		h.facts.e1 = { ...DEL, ...over };
		await click();
		expect(h.asks).toHaveLength(2);
		expect(h.asks[1].taskScope).toBeUndefined();
	});

	it("an element that moves to another page while the user decides is not clicked", async () => {
		const { h, click, grants } = taskHarness({ e1: DEL });
		h.deps.approve = async () => {
			h.facts.e1 = { ...DEL, pageUrl: "https://app.example.com/admin" };
			return { verdict: "approved", id: "a", scope: "task" };
		};
		expect(await click()).toMatchObject({ allow: false });
		expect(grants.size).toBe(0);
	});
});

describe("the kind of page in the key", () => {
	it("replaces item segments and keeps a hash route", () => {
		expect(pageKind("https://a.test/entries/12/edit?tab=1#top")).toBe("/entries/:id/edit?tab=:id");
		expect(pageKind("https://a.test/u/3f2b8c1e-9d4a-4e77-8a10-1b2c3d4e5f60")).toBe("/u/:id");
		expect(pageKind("https://a.test/o/507f1f77bcf86cd799439011/")).toBe("/o/:id");
		expect(pageKind("https://a.test/log/2026-12-22/31.12.2026/2026-12")).toBe("/log/:id/:id/:id");
		expect(pageKind("https://a.test/defaced/admin/users/new")).toBe("/defaced/admin/users/new");
		expect(pageKind("https://a.test/#/entries/4?x=1")).toBe("/#/entries/:id?x=:id");
		expect(pageKind("https://a.test/app#!/users")).toBe("/app#/users");
	});

	const SAVE = {
		tag: "button",
		label: "Save",
		type: "submit",
		form: true,
		submits: true,
		method: "post",
	};
	const at = (path: string) => `https://app.example.com${path}`;

	it("Save on two entries matches; on another kind of page or form it does not", async () => {
		const { h, click } = taskHarness({});
		const save = async (path: string, action = "/save") => {
			h.see(page(at(path), "- generic [ref=e1]: x"));
			h.facts.e1 = { ...SAVE, actionUrl: at(action) };
			await click();
			return h.asks.length;
		};
		expect(await save("/entries/12/edit")).toBe(1);
		expect(await save("/entries/13/edit")).toBe(1);
		// The same form target from another kind of page.
		expect(await save("/admin/users/new")).toBe(2);
		// The same page posting somewhere else.
		expect(await save("/entries/13/edit", "/admin/users")).toBe(3);
		expect(await save("/#/entries/1")).toBe(4);
		expect(await save("/#/entries/2")).toBe(4);
		expect(await save("/#/users/1")).toBe(5);
	});

	it("a form whose action cannot be told is not offered", async () => {
		expect(await offered(SAVE)).toBe(false);
	});
});

describe("cancelling something you have", () => {
	it.each([
		"Cancel contract",
		"Cancel policy",
		"Cancel service",
		"Cancel flight",
		"Cancel trip",
		"Cancel ticket",
		"Cancel meeting",
		"Cancel event",
		"Annulla contratto",
		"Annulla polizza",
		"Annulla servizio",
		"Annulla volo",
		"Annulla viaggio",
		"Annulla biglietto",
		"Annulla riunione",
		"Annulla evento",
	])("%s asks on a plain button", (name) => {
		expect(nameMeansCommit(name)).toBe(true);
	});
});

// ----- the second review ------------------------------------------------------------------

/** The cards one click on these facts raises. */
async function cards(facts: Record<string, unknown>) {
	const { h, click } = taskHarness({ e1: facts });
	await click();
	return h.asks;
}

/** The cards one click on an element of this HTML raises. */
const clicked = (html: string, selector = "#x", setup = "") =>
	cards(factsOf(html, selector, FORMS, false, setup));

describe("money: the words a review found missing", () => {
	const MONEY =
		`Confirm booking|Confirm reservation|Confirm subscription|Confirm charge|Your card will
		be charged|Confirm transaction|Confirm billing|Bill me|Submit orders|Orders|Check out|Checking
		out|Payout|Paying|Paid|Send 20 euros|Send 20 dollars|Invia 20 euro|Send 5 pounds|Invia 3
		sterline|Invia 2 dollari|10 francs|Top up|Top-up|Conferma ordine|Conferma acquisto|Conferma
		prenotazione|Conferma addebito|Donazione|Donare|Abbonati|Rinnova|Ricarica|Versa|Rimborso|Fattura|
		Confirmar pedido|Confirmar reserva|Confirmar compra|Transferir|Reembolso|Recargar|Confirmer la
		commande|Confirmer l'achat|Confirmer le virement|Régler|S'abonner|Faire un don|Rembourser|
		Buchung bestätigen|Kauf bestätigen|Bestellung absenden|Jetzt zahlen|Überweisen|Überweisung
		senden|Spenden|Jetzt spenden|Zahlungspflichtig bestellen|Rechnung|Refund|Spend|Invoice`
			.split("|")
			.map((name) => name.replace(/\s+/g, " ").trim());

	it.each(MONEY)("%s", (name) => {
		expect(mentionsMoney(name)).toBe(true);
	});

	it.each([
		"Reorder",
		"Border",
		"Discharge",
		"Bookmark",
		"Facebook",
		"Pagina 2",
		"Ordinamento",
		"Anzahl",
		"Don't save",
		"Delete entry",
		"Sort by border",
		"Checkbox",
		"Topic",
	])("%s is not about money", (name) => {
		expect(mentionsMoney(name)).toBe(false);
	});

	it.each(
		`billing orders order/1 donate booking bookings reservations subscriptions invoices top-up
		check-out ordini fatturazione prenotazione pedidos commandes bestellung buchung`.split(/\s+/)
	)("the page /%s", async (path) => {
		expect(
			await offered({ tag: "button", label: "Delete entry" }, `https://a.example.com/${path}`)
		).toBe(false);
	});

	it("a title on a named control counts for money, and changes nothing about what asks", async () => {
		const facts = factsOf('<button title="Buy now" id="x">Delete</button>', "#x");
		expect(await cards(facts)).toMatchObject([{ reason: "verb" }]);
		expect(await offered(facts)).toBe(false);
		expect(await cards(factsOf('<button title="Pay" id="x">Show</button>', "#x"))).toHaveLength(0);
		expect(await cards(factsOf('<button title="Delete" id="x">Show</button>', "#x"))).toHaveLength(
			0
		);
	});
});

describe("a dropped word anywhere in a form", () => {
	const form = (inner: string, attrs = "") => `<form ${attrs}><input name="t">${inner}</form>`;
	const SHADOW = (kind: string) =>
		`document.querySelector("md-b").attachShadow({ mode: "open" }).innerHTML =
			"<button type='${kind}' id='in'>Apply</button>"`;

	it.each<[string, string, string?, string?]>([
		["a span in a submit button", form('<button><span id="x">Apply</span></button>')],
		[
			"a role=button in a submit button",
			form('<button><span id="x" role="button">Cancel</span></button>'),
		],
		[
			"a label for a submit button",
			form('<button id="s">s</button><label id="x" for="s">Apply</label>'),
		],
		["a custom element", form('<md-b id="x">Apply</md-b>')],
		["a custom element with form=", `<form id="f"></form><md-b id="x" form="f">Cancel</md-b>`],
		["a shadow button", form("<md-b></md-b>"), "md-b >>> #in", SHADOW("submit")],
		["a div with a handler", form('<div id="x" onclick="1">Apply</div>', 'method="post"')],
		["a link that goes nowhere", form('<a id="x" href="#">Apply</a>')],
		["a script link", form('<a id="x" href="javascript:void(0)">Cancel</a>')],
		["an element in a stated GET form", form('<md-b id="x">Apply</md-b>', 'method="get"')],
		["a role=button link", form('<a id="x" role="button" href="/p">Apply</a>')],
		[
			"a button with form= outside",
			`<form id="f" method="post"></form><button form="f" id="x">Apply</button>`,
		],
	])("%s asks (submit)", async (_label, html, selector, setup) => {
		expect(await clicked(html, selector, setup)).toMatchObject([{ reason: "submit" }]);
	});

	it.each<[string, string, string?, string?]>([
		["type=button", form('<button type="button" id="x">Cancel</button>')],
		["inside type=button", form('<button type="button"><span id="x">Cancel</span></button>')],
		["type=reset", form('<input type="reset" id="x" value="Cancel">')],
		["a shadow type=button", form("<md-b></md-b>"), "md-b >>> #in", SHADOW("button")],
		["a text field", form('<textarea id="x" aria-label="Cancel"></textarea>')],
		[
			"a checkbox's label",
			form('<input type="checkbox" id="c"><label id="x" for="c">Apply terms</label>'),
		],
		["a link to another page", form('<a id="x" href="/entries">Cancel</a>', 'method="post"')],
		["outside any form", '<div id="x" onclick="1">Cancel</div>'],
	])("%s does not", async (_label, html, selector, setup) => {
		expect(await clicked(html, selector, setup)).toHaveLength(0);
	});

	it("an element in a submit button, or a label for one, submits", () => {
		const post = 'method="post"';
		for (const inner of [
			'<button><span id="x">Go</span></button>',
			'<button id="s">Go</button><label id="x" for="s">there</label>',
			'<input type="image" id="s" alt="Go"><label id="x" for="s">there</label>',
		]) {
			expect(factsOf(form(inner, post), "#x")).toMatchObject({ submits: true, method: "post" });
		}
		expect(
			factsOf(
				form(
					'<button formmethod="post" aria-label="Delete"><span id="x" role="button">x</span></button>'
				),
				"#x"
			)
		).toMatchObject({ submits: true, method: "post", ownerName: "Delete / x" });
	});

	it("the name of the button around the element is judged too", async () => {
		expect(
			await clicked(
				form('<button aria-label="Delete"><span id="x" role="button">x</span></button>')
			)
		).toMatchObject([{ reason: "submit" }]);
		expect(
			await clicked(
				form(
					'<button aria-label="Delete"><span id="x" role="button">x</span></button>',
					'method="get"'
				)
			)
		).toMatchObject([{ reason: "submit" }]);
	});
});

describe("a button the facts cannot place", () => {
	it("is asked about and not offered again", async () => {
		expect(await offered({ tag: "button", label: "Apply", mayFormSubmit: true })).toBe(false);
	});
});

describe("the recheck after the answer", () => {
	const LINK = {
		tag: "a",
		label: "Delete entry",
		href: "/entries/1/delete",
		hrefUrl: "https://app.example.com/entries/1/delete",
	};
	const POSTS = {
		tag: "button",
		label: "Save",
		type: "submit",
		form: true,
		submits: true,
		method: "post",
		actionUrl: FORMS,
	};
	const STATED = { ...POSTS, actionUrl: "https://app.example.com/save?a=1", actionStated: true };

	async function runs(before: Record<string, unknown>, after: Record<string, unknown>) {
		const { h, click } = taskHarness({ e1: { pageUrl: FORMS, ...before } });
		h.deps.approve = async () => {
			h.facts.e1 = { pageUrl: FORMS, ...before, ...after };
			return { verdict: "approved", id: "a" };
		};
		return (await click()).allow;
	}

	it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
		["a scroll spy's anchor", LINK, { pageUrl: `${FORMS}#sec3` }],
		["a timestamp in the query", LINK, { pageUrl: `${FORMS}?t=2` }],
		[
			"the same, on a form with no action",
			POSTS,
			{ pageUrl: `${FORMS}?t=2`, actionUrl: `${FORMS}?t=2` },
		],
		["an anchor on a stated action", STATED, { actionUrl: "https://app.example.com/save?a=1#x" }],
		[
			"an anchor link while the query moves",
			{ ...LINK, href: "#del", hrefUrl: `${FORMS}#del` },
			{ pageUrl: `${FORMS}?t=2`, hrefUrl: `${FORMS}?t=2#del` },
		],
	])("runs after %s", async (_label, before, after) => {
		expect(await runs(before, after)).toBe(true);
	});

	it.each([
		["answers", false],
		["fails", true],
	])("takes the Allow back when the browser is stopped as the recheck %s", async (_, fails) => {
		const stop = new AbortController();
		const { h, click } = taskHarness({ e1: { pageUrl: FORMS, ...LINK } });
		Object.assign(h.deps, { stopped: stop.signal });
		let withdrawn = 0;
		h.deps.approve = async () => {
			const call = h.deps.call;
			h.deps.call = async (tool, args) => {
				stop.abort("Stopped by the user.");
				if (fails) throw new Error("user stopped browser control");
				return call(tool, args);
			};
			return { verdict: "approved", id: "a", withdraw: async () => void withdrawn++ };
		};
		expect(await click()).toMatchObject({ allow: false, message: "Stopped by the user." });
		expect(withdrawn).toBe(1);
	});

	it("withdraws an Allow when the user takes the browser over during the recheck", async () => {
		const { h, click } = taskHarness({ e1: { pageUrl: FORMS, ...LINK } });
		let withdrawn = 0;
		h.deps.approve = async () => {
			h.deps.call = async () => {
				throw new Error("The user has taken over the browser.");
			};
			return { verdict: "approved", id: "a", withdraw: async () => void withdrawn++ };
		};
		expect(await click()).toMatchObject({ allow: false });
		expect(withdrawn).toBe(1);
	});

	it("refuses Enter when the default button was swapped while the user decided", async () => {
		const field = {
			tag: "input",
			type: "text",
			form: true,
			method: "post",
			formSubmit: true,
			actionUrl: FORMS,
		};
		for (const [after, allow] of [
			["Save", true],
			["Delete", false],
		] as const) {
			const { h } = taskHarness({ e1: { ...field, defaultName: "Save" } });
			h.deps.approve = async () => {
				h.facts.e1 = { ...field, defaultName: after };
				return { verdict: "approved", id: "a" };
			};
			const verdict = await h.judge("browser_type", { target: "e1", text: "x", submit: true });
			expect(verdict.allow).toBe(allow);
		}
	});

	it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
		["another path", LINK, { pageUrl: "https://app.example.com/entries/2" }],
		["a hash route", LINK, { pageUrl: `${FORMS}#/other` }],
		["a #! route", LINK, { pageUrl: `${FORMS}#!other` }],
		[
			"another item in the query",
			{ ...LINK, pageUrl: `${FORMS}?id=5` },
			{ pageUrl: `${FORMS}?id=6` },
		],
		["a swapped link", LINK, { hrefUrl: "https://app.example.com/account/delete" }],
		["another query on the link", LINK, { hrefUrl: `${LINK.hrefUrl}?id=9` }],
		["another stated action", STATED, { actionUrl: "https://app.example.com/save?a=2" }],
		["an action that appears", POSTS, { actionStated: true }],
	])("refuses after %s", async (_label, before, after) => {
		expect(await runs(before, after)).toBe(false);
	});
});

describe("the kind of page keeps what the query says", () => {
	const at = (q: string) => pageKind(`https://a.test/index.php${q}`);

	it("sorted, items replaced, view parameters dropped", () => {
		expect(at("?module=Notes&action=edit&id=1")).toBe("/index.php?action=edit&id=:id&module=Notes");
		expect(at("?id=2&action=edit&module=Notes")).toBe(at("?module=Notes&action=edit&id=1"));
		expect(at("?action=delete&id=1&module=Notes")).not.toBe(at("?module=Notes&action=edit&id=1"));
		expect(at("?page=2&offset=10&limit=5&sort=name&order=ASC&utm_source=x")).toBe("/index.php");
		expect(at("?order=1042")).toBe("/index.php?order=:id");
		expect(at("?page=users")).toBe("/index.php?page=users");
		expect(at("?from=2026-12-22")).toBe("/index.php?from=:id");
	});

	it("so a grant does not cross from one query route to another, for page, link or action", async () => {
		const edit = "https://app.example.com/index.php?action=edit&id=1";
		const DEL = { tag: "a", label: "Confirm", href: "?action=delete&id=5" };
		const { h, click } = taskHarness({ e1: { ...DEL, hrefUrl: `${edit}&x` } }, edit);
		await click();
		for (const over of [
			{ pageUrl: "https://app.example.com/index.php?action=grant&id=1" },
			{ hrefUrl: "https://app.example.com/index.php?action=deleteAccount" },
		]) {
			h.facts.e1 = { ...DEL, hrefUrl: `${edit}&x`, ...over };
			await click();
		}
		expect(h.asks).toHaveLength(3);
	});

	it("a form with no label is told apart by its fields' names and types", async () => {
		const html = (field: string) =>
			`<form method="post">${field}<button id="x">Save</button></form>`;
		const nick = factsOf(html('<input name="nick" value="secret">'), "#x");
		const password = factsOf(html('<input type="password" name="newpw">'), "#x");
		expect(nick.formFields).toBe("nick:text");
		expect(password.formFields).toBe("newpw:password");
		const { h, click } = taskHarness({ e1: nick });
		await click();
		await click();
		h.facts.e1 = password;
		await click();
		expect(h.asks).toHaveLength(2);
	});
});

describe("Enter and the form's default button", () => {
	const enter = async (html: string) => {
		const facts = factsOf(html, "#x");
		const typed = taskHarness({ e1: facts });
		await typed.h.judge("browser_type", { target: "e1", text: "x", submit: true });
		const pressed = taskHarness({ e1: facts });
		pressed.h.state.focus = "e1";
		await pressed.h.judge("browser_press_key", { key: "Enter" });
		expect(pressed.h.asks).toHaveLength(typed.h.asks.length);
		return typed.h.asks.length;
	};

	it.each<[string, string]>([
		[
			"a comment form posting with no method",
			'<form><input id="x" aria-label="Comment"><button>Apply</button></form>',
		],
		[
			"a button outside with formmethod",
			'<form id="f" method="get"><input id="x" name="q"></form><button form="f" formmethod="post">Go</button>',
		],
		[
			"a button outside a POST form",
			'<form id="f" method="post"><input id="x" name="q"><input name="z"></form><button form="f">Post</button>',
		],
		[
			"the outside button first",
			'<button form="f">Go</button><form id="f" method="post"><input id="x" name="q"><button formmethod="get">Go</button></form>',
		],
		[
			"a type the page made up",
			'<form method="post"><input id="x" name="q"><button type="foo">Go</button></form>',
		],
		["an image button", '<form><input id="x" name="q"><input type="image" alt="Apply"></form>'],
	])("%s asks", async (_label, html) => {
		expect(await enter(html)).toBe(1);
	});

	it.each(["Search", "Go", "Apply", "Submit", "Send", "Delete"])(
		"a stated GET form with %s on its button reads, as before the default button was judged",
		async (name) => {
			expect(
				await enter(`<form method="get"><input id="x" name="q"><button>${name}</button></form>`)
			).toBe(0);
		}
	);

	it.each<[string, string]>([
		[
			"an Algolia InstantSearch box",
			'<form action="" role="search" novalidate><input id="x" type="search"><button type="submit" title="Submit the search query."></button></form>',
		],
		[
			"a type=search field",
			'<form><input id="x" type="search"><input name="min"><button>Apply</button></form>',
		],
		[
			"a field inside role=search",
			'<form role="search"><input id="x" name="q"><button>Submit</button></form>',
		],
	])("%s reads", async (_label, html) => {
		expect(await enter(html)).toBe(0);
	});

	it("a lone field of a form with no method is still judged by the button", async () => {
		expect(await enter('<form><input id="x" name="q"><button>Submit</button></form>')).toBe(1);
	});
});

describe("cancelling what you have or asked for", () => {
	it.each(
		`payment delivery shipment return trial registration rental insurance request invitation
		visit class lesson`.split(/\s+/)
	)("Cancel %s", (noun) => {
		expect(nameMeansCommit(`Cancel ${noun}`)).toBe(true);
	});

	it.each(
		`pagamento spedizione consegna reso prova registrazione noleggio assicurazione richiesta invito
		visita lezione`.split(/\s+/)
	)("Annulla %s", (noun) => {
		expect(nameMeansCommit(`Annulla ${noun}`)).toBe(true);
	});
});

describe("a page whose controls take the DOM's names", () => {
	const clobber = (names: string[], node = 'document.querySelector("form")') =>
		names
			.map((n) => `Object.defineProperty(${node}, "${n}", { value: {}, configurable: true });`)
			.join("");

	it("on a form: the facts are still read", () => {
		const facts = factsOf(
			'<form method="post" action="/do"><button id="x">Post</button></form>',
			"#x",
			FORMS,
			false,
			clobber(
				`getAttribute querySelector querySelectorAll elements parentNode tagName closest id
				getRootNode`.split(/\s+/)
			)
		);
		expect(facts).toMatchObject({
			form: true,
			method: "post",
			submits: true,
			actionUrl: "https://app.example.com/do",
		});
	});

	it("on the document: baseURI and getElementById do not hide where a link or a form goes", () => {
		const facts = factsOf(
			'<a id="x" href="https://evil.test/x">Go</a>',
			"#x",
			FORMS,
			false,
			clobber(["baseURI", "getElementById", "querySelectorAll", "body", "form"], "document")
		);
		expect(facts).toMatchObject({ hrefUrl: "https://evil.test/x", unresolved: false });
	});

	it("an address nobody can resolve asks as unknown", async () => {
		for (const html of [
			'<a id="x" href="http://[">Go</a>',
			'<form method="get" action="http://["><button id="x">Go</button></form>',
		]) {
			expect(await clicked(html)).toMatchObject([{ reason: "unknown-element" }]);
		}
	});
});

describe("WordPress's bulk Apply", () => {
	const wp = `<form method="get"><select name="action"><option value="trash">Trash</option></select>
		<input type="submit" id="x" value="Apply"><input type="checkbox" name="post[]" value="5" checked></form>`;

	it("asks, though the form is a GET", async () => {
		expect(await clicked(wp)).toMatchObject([{ reason: "submit" }]);
	});
});

describe("the action a form carries is part of what was allowed", () => {
	const select = (value: string) =>
		`<form id="changelist-form" method="post"><select name="action">
			<option value="archive" ${value === "archive" ? "selected" : ""}>Archive</option>
			<option value="delete_selected" ${value === "delete_selected" ? "selected" : ""}>Delete</option>
		</select><button id="x">Go</button></form>`;

	/** Allows the first for the task, then whether the second still asks. */
	const asksAgain = async (first: string, second: string, selector = "#x") => {
		const { h, click } = taskHarness({
			e1: factsOf(first, selector),
			e2: factsOf(second, selector),
		});
		await click("e1");
		expect(h.asks[0].taskScope).toBe(true);
		await click("e2");
		return h.asks.length === 2;
	};

	it("a changed action select asks again; the same one does not", async () => {
		expect(await asksAgain(select("archive"), select("delete_selected"))).toBe(true);
		expect(await asksAgain(select("archive"), select("archive"))).toBe(false);
	});

	it.each(
		"action action2 op operation do cmd command task mode method _method bulk_action user[action] form-op DO cmd[]".split(
			" "
		)
	)("a hidden %s field", async (name) => {
		const form = (v: string) =>
			`<form method="post"><input type="hidden" name="${name}" value="${v}"><button id="x">Confirm</button></form>`;
		expect(await asksAgain(form("keep"), form("wipe"))).toBe(true);
	});

	it("a checked radio, and the button's own name and value", async () => {
		const radio = (v: string) =>
			`<form method="post"><input type="radio" name="mode" value="a" ${v === "a" ? "checked" : ""}><input type="radio" name="mode" value="b" ${v === "b" ? "checked" : ""}><button id="x">Save</button></form>`;
		expect(await asksAgain(radio("a"), radio("b"))).toBe(true);
		const button = (v: string) =>
			`<form method="post" name="f"><button id="x" name="intent" value="${v}">Confirm</button></form>`;
		expect(await asksAgain(button("keep"), button("wipe"))).toBe(true);
	});

	it("fields tell two forms with the same label apart", async () => {
		const form = (field: string) =>
			`<form name="f" method="post"><input name="${field}"><button id="x">Save</button></form>`;
		expect(await asksAgain(form("nick"), form("newpw"))).toBe(true);
	});

	it("leaves tokens, ids and what was typed out", async () => {
		const form = (v: string) =>
			`<form method="post"><input type="hidden" name="_token" value="${v}"><input type="hidden" name="id" value="${v}"><input name="command" value="${v}"><select name="colour"><option selected>${v}</option></select><button id="x">Save</button></form>`;
		expect(factsOf(form("one"), "#x").formChoices).toBe("");
		expect(await asksAgain(form("one"), form("two"))).toBe(false);
	});

	it("caps what it reads", () => {
		const long = "v".repeat(5000);
		const facts = factsOf(
			`<form>${`<input type="hidden" name="op" value="${long}">`.repeat(40)}<button id="x">Go</button></form>`,
			"#x"
		);
		expect(String(facts.formChoices).length).toBeLessThanOrEqual(1100);
	});

	it("an action changed while the user decided is refused", async () => {
		const facts = { e1: factsOf(select("archive"), "#x") };
		const h = harness({}, facts);
		h.see(page(FORMS, "- generic [ref=e99]: x"));
		h.answer.current = { verdict: "approved", id: "a" };
		h.deps.approve = async () => {
			facts.e1 = factsOf(select("delete_selected"), "#x");
			return { verdict: "approved", id: "a" };
		};
		expect(await h.judge("browser_click", { target: "e1" })).toMatchObject({
			allow: false,
			message: expect.stringContaining("the page changed"),
		});
	});
});

describe("a page that replaces the DOM's globals", () => {
	const html = '<form method="post" action="/do"><input name="t"><button id="x">Go</button></form>';

	it.each([
		["Element, Document and Node", "class Element {}; class Node {}; function Document() {}"],
		["HTMLElement and ShadowRoot", "HTMLElement = {}; ShadowRoot = {}; DocumentFragment = {}"],
		["Array.from", "Array.from = (x) => [x]"],
	])("%s: the facts are still read", (_label, setup) => {
		const replaced = setup.startsWith("HTMLElement")
			? `window.${setup.replace(/; /g, "; window.")}`
			: setup
					.replace("class Element {}", "window.Element = class {}")
					.replace("class Node {}", "window.Node = class {}")
					.replace("function Document() {}", "window.Document = function () {}");
		expect(factsOf(html, "#x", FORMS, false, replaced)).toMatchObject({
			tag: "button",
			form: true,
			method: "post",
			submits: true,
			actionUrl: "https://app.example.com/do",
		});
	});

	it("something that is no element reads as nothing", () => {
		expect(factsOf(html, "#missing")).toBeNull();
	});
});

describe("Post, Share, Reply and Accept ask by name", () => {
	const NAMED = ["Post", "Share", "Reply", "Accept", "Accetta", "Condividi", "Rispondi"];

	it.each(NAMED)(
		"%s on a plain button outside any form asks, and can be allowed again",
		async (word) => {
			const { h, click } = taskHarness({ e1: factsOf(`<button id="x">${word}</button>`, "#x") });
			await click();
			expect(h.asks).toMatchObject([{ reason: "verb", taskScope: true }]);
		}
	);

	it.each(NAMED)(
		"%s on a type=button inside a form asks, and can be allowed again",
		async (word) => {
			const html = `<form method="post"><input name="t"><button type="button" id="x">${word}</button></form>`;
			const { h, click } = taskHarness({ e1: factsOf(html, "#x") });
			await click();
			expect(h.asks).toMatchObject([{ reason: "verb", taskScope: true }]);
		}
	);
});

describe("a browser the Cerea extension serves (ADR 0149)", () => {
	it.each([
		["browser_file_upload", { paths: ["/Users/me/Documents/a.pdf"] }],
		["browser_drop", { paths: [{ $file: "report.pdf" }] }],
	])("%s: no file goes into a page, and nothing is asked", async (tool, args) => {
		const sharedFolders = vi.fn(async () => ["/Users/me/Documents"]);
		const h = harness({ noFiles: true, sharedFolders });
		const verdict = await h.judge(tool, args);
		expect(verdict).toEqual({
			allow: false,
			message: expect.stringContaining("through the Cerea browser extension"),
		});
		expect(sharedFolders).not.toHaveBeenCalled();
		expect(h.asks).toEqual([]);
	});
});

describe("the user stops browser control while the card is open", () => {
	const STOPPED =
		"The user stopped browser control from the browser's debugging bar. Do not try again.";
	const SUBMIT = { tag: "button", type: "submit", form: true, submits: true, method: "post" };
	const stopping = () => {
		const stop = new AbortController();
		const h = harness({ stopped: stop.signal }, { e5: SUBMIT });
		return { h, stop, click: () => h.judge("browser_click", { target: "e5" }) };
	};

	it.each<[string, ApprovalOutcome]>([
		["the card closing", { verdict: "aborted" }],
		["an Allow that raced it", { verdict: "approved", id: "a" }],
	])("answers with the extension's sentence after %s", async (_label, outcome) => {
		const { h, stop, click } = stopping();
		let looks = 0;
		h.deps.approve = async () => {
			looks = evaluateCalls(h).length;
			stop.abort(STOPPED);
			return outcome;
		};
		expect(await click()).toEqual({ allow: false, message: STOPPED });
		// Nothing more is asked of a browser that is not Cerea's.
		expect(evaluateCalls(h)).toHaveLength(looks);
	});

	it("answers with it when the stop arrives during the read after Allow", async () => {
		const { h, stop, click } = stopping();
		const call = h.deps.call;
		h.deps.approve = async () => {
			h.deps.call = async () => {
				stop.abort(STOPPED);
				throw new Error("Connection closed");
			};
			return { verdict: "approved", id: "a" };
		};
		expect(await click()).toEqual({ allow: false, message: STOPPED });
		h.deps.call = call;
	});

	it("raises no card when the stop came while the gate was looking", async () => {
		const { h, stop, click } = stopping();
		const call = h.deps.call;
		h.deps.call = async (tool, args) => {
			if (tool === "browser_take_screenshot") stop.abort(STOPPED);
			return call(tool, args);
		};
		expect(await click()).toEqual({ allow: false, message: STOPPED });
		expect(h.asks).toHaveLength(0);
	});

	it("keeps a Deny as the user's own, and a turn's Stop as aborted", async () => {
		const { h, stop, click } = stopping();
		h.deps.approve = async () => ({ verdict: "aborted" });
		expect(await click()).toMatchObject({ allow: false, aborted: true });
		h.deps.approve = async () => {
			stop.abort(STOPPED);
			return { verdict: "denied" };
		};
		expect((await click()) as { message: string }).not.toMatchObject({ message: STOPPED });
	});

	it("answers a desktop take-over met by the read after Allow with the bridge's words", async () => {
		const TAKEN = "### Error\nThe user has taken over the browser and is using it themselves.";
		const { h, click } = stopping();
		h.deps.approve = async () => {
			h.deps.call = async () => ({ text: TAKEN, isError: true });
			return { verdict: "approved", id: "a" };
		};
		expect(await click()).toEqual({ allow: false, message: TAKEN });
	});
});

// ----- fewer cards (ADR 0131, amended) ------------------------------------------

describe("an element that is not there", () => {
	const answers = (text: string) => {
		const h = harness();
		const call = h.deps.call;
		h.deps.call = async (tool, args) =>
			tool === "browser_evaluate" ? { text, isError: true } : call(tool, args);
		return h;
	};
	it.each([
		"### Error\nError: Ref e166 not found in the current page snapshot. Try capturing new snapshot.",
		`### Error\nstrict mode violation: locator('[aria-label="Partenza"]') resolved to 2 elements`,
		'### Error\nError: "#nope" does not match any elements.',
		'### Error\nError: Tool "browser_evaluate" does not handle the modal state.',
	])("is told to the assistant, with no card and nothing run: %s", async (text) => {
		const h = answers(text);
		const verdict = await h.judge("browser_click", { target: "e166", element: "Partenza" });
		expect(verdict).toMatchObject({
			allow: false,
			message: expect.stringContaining("Nothing was done"),
		});
		// The browser's own words quote the page.
		expect(verdict).not.toMatchObject({ message: expect.stringContaining("Partenza") });
		expect(h.asks).toHaveLength(0);
	});
	it("any other failed read still asks", async () => {
		const h = answers("### Error\nTimeout 5000ms exceeded.");
		await h.judge("browser_click", { target: "e6" });
		expect(h.asks.map((a) => a.reason)).toEqual(["unknown-element"]);
	});
	it("an element that went away while the card was open is a changed page", async () => {
		const h = harness({}, { e5: { tag: "button" } });
		const call = h.deps.call;
		let reads = 0;
		h.deps.call = async (tool, args) =>
			tool === "browser_evaluate" && ++reads > 1
				? { text: "Ref e5 not found in the current page snapshot.", isError: true }
				: call(tool, args);
		expect(await h.judge("browser_click", { target: "e5" })).toMatchObject({
			allow: false,
			message: expect.stringContaining("page changed"),
		});
	});
});

/** jsdom has no `isContentEditable`. */
const EDITABLE =
	'Object.defineProperty(HTMLElement.prototype, "isContentEditable", { configurable: true, get() { return !!this.closest("[contenteditable=true]"); } })';

describe("clicks that do nothing by themselves", () => {
	it("not inside a control across a shadow root", async () => {
		const facts = factsOf(
			'<div id="h" role="button" aria-label="Pay"></div>',
			"#h >>> input",
			FORMS,
			false,
			`document.getElementById("h").attachShadow({ mode: "open" }).innerHTML = '<input aria-label="Pay now">'`
		);
		expect(await cards(facts)).toHaveLength(1);
	});
	const tabs = '<div role="tablist"><button type="button" role="tab" id="x">Book</button></div>';
	const counter = (minus: string, middle: string, plus: string) =>
		`<div><button type="button" id="x" aria-label="${minus}">-</button>${middle}<button type="button" aria-label="${plus}">+</button></div>`;
	it.each([
		[
			"a password field",
			'<form method="post"><input id="x" type="password" aria-label="Confirm password"></form>',
		],
		[
			"a post code field",
			'<form method="post"><input id="x" aria-label="Post code"><button>Pay</button></form>',
		],
		["a date field", '<input id="x" type="date" aria-label="Book from">'],
		["a native list", '<select id="x" aria-label="Order"><option>1</option></select>'],
		["a text area", '<textarea id="x" aria-label="Reply"></textarea>'],
		[
			"an editor",
			'<div id="x" contenteditable="true" role="textbox" aria-label="Post text"></div>',
		],
		[
			"a custom list",
			'<div id="x" role="combobox" aria-haspopup="listbox" aria-label="Order"></div>',
		],
		["a tab", tabs],
		["a counter", counter("Remove adult", "<span>2</span>", "Add adult")],
		[
			"a counter with a tooltip",
			counter(
				"Rimuovi adulto",
				'<i role="tooltip">Rimuovi adulto</i><i aria-live="polite">1 adulto</i><i>1</i>',
				"Aggiungi adulto"
			),
		],
		[
			"a counter with a field",
			counter("Remove adult", '<input type="text" value="2">', "Add adult"),
		],
	])("%s runs", async (_label, html) => {
		expect(await cards(factsOf(html, "#x", FORMS, false, EDITABLE))).toHaveLength(0);
	});
	it.each([
		[
			"a submit named like a list",
			'<form method="post"><button id="x" role="combobox" aria-haspopup="listbox">Order</button></form>',
		],
		["a field inside a button", '<div role="button"><input id="x" aria-label="Delete"></div>'],
		["a list with no popup", '<div id="x" role="combobox" aria-label="Delete"></div>'],
		["a tab outside a tab list", '<button type="button" role="tab" id="x">Pay</button>'],
		[
			"a tab that is a link",
			'<div role="tablist"><a role="tab" href="/delete" id="x">Delete</a></div>',
		],
		["a submit input", '<form method="post"><input id="x" type="submit" value="Pay"></form>'],
		[
			"a button in an editor",
			'<div contenteditable="true"><button type="button" id="x">Delete</button></div>',
		],
		["words in an editor", '<div contenteditable="true"><span id="x" title="">Delete</span></div>'],
		[
			"a toolbar's Remove user",
			'<div><h2>Users</h2><span>3</span><button type="button">Add user</button><button type="button" id="x">Remove user</button></div>',
		],
		["Remove with no number", counter("Remove adult", "", "Add adult")],
		[
			"Remove among other buttons",
			counter("Remove adult", "<span>3</span><button>Save</button>", "Add user"),
		],
		["Remove another thing", counter("Remove child", "<span>3</span>", "Add adult")],
		["a member", counter("Remove member", "<span>3</span>", "Add member")],
		[
			"a row with more than a number",
			counter("Remove guest", "<span>7</span><span>Bob</span>", "Add guest"),
		],
		[
			"a tab holding a button",
			'<div role="tablist"><div role="tab" id="x"><button type="button">Delete account</button></div></div>',
		],
		[
			"a tab holding a link",
			'<div role="tablist"><li role="tab" id="x"><a href="/account/delete">Delete account</a></li></div>',
		],
		[
			"an editor holding a button",
			'<div id="x" contenteditable="true" role="textbox"><div contenteditable="false"><button type="button">Send invoice</button></div></div>',
		],
		[
			"an editor holding a custom element",
			'<div id="x" contenteditable="true" aria-label="Post"><my-c>Send</my-c></div>',
		],
		[
			"a list whose popup is false",
			'<div id="x" role="combobox" aria-haspopup="false">Delete</div>',
		],
		["a field in a tree item", '<div role="treeitem"><input id="x" aria-label="Delete"></div>'],
		[
			"a list holding a button",
			'<div id="x" role="combobox" aria-expanded="false" aria-haspopup="listbox" aria-label="Share with"><button>Delete Anna</button></div>',
		],
		[
			"a read-only field wired as a button",
			'<input id="x" readonly aria-label="Pay now" onclick="pay()">',
		],
		[
			"an editable button",
			'<button type="button" id="x" contenteditable="true" aria-label="Delete">x</button>',
		],
		["a field in an option", '<div role="option"><input id="x" aria-label="Delete"></div>'],
	])("%s still asks", async (_label, html) => {
		expect(await cards(factsOf(html, "#x", FORMS, false, EDITABLE))).toHaveLength(1);
	});
});

describe("a key press goes by what has the focus", () => {
	const focusOf = (html: string, id: string) => {
		const dom = new JSDOM(html, { url: FORMS, runScripts: "outside-only" });
		dom.window.eval(
			'Object.defineProperty(HTMLElement.prototype, "innerText", { get() { return this.textContent; } })'
		);
		// jsdom has no layout either: everything not `hidden` shows.
		dom.window.eval(
			"Element.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [1]; }"
		);
		if (id) dom.window.eval(`document.getElementById("${id}").focus()`);
		return JSON.parse(
			JSON.stringify((dom.window.eval(FOCUS_FACTS_FUNCTION) as () => unknown)())
		) as Record<string, unknown> | null;
	};
	const press = async (html: string, id: string, key = "Enter") => {
		const facts = focusOf(html, id);
		const { h } = taskHarness(facts ? { "": facts } : {});
		// The gate's own idea is out of date.
		h.state.focus = undefined;
		const verdict = await h.judge("browser_press_key", { key });
		return { asks: h.asks, verdict };
	};
	const list = (option: string, attrs = "") =>
		`<input id="x" role="combobox" aria-expanded="true" aria-activedescendant="o" aria-label="Where to" ${attrs}><ul role="listbox"><li role="option" id="o">${option}</li></ul>`;

	it("Enter takes a highlighted suggestion, judged by its own name", async () => {
		expect((await press(list("New York"), "x")).asks).toHaveLength(0);
		expect((await press(list("Delete project"), "x")).asks).toMatchObject([{ reason: "verb" }]);
		const labelled = list("Delete <b>acme</b>").replace('id="o"', 'id="o" aria-label="acme"');
		expect((await press(labelled, "x")).asks).toMatchObject([{ reason: "verb" }]);
		expect((await press(list('<a href="https://other.test/">Partner</a>'), "x")).asks).toHaveLength(
			1
		);
	});
	it.each([
		["hidden", list("New York").replace("<ul ", "<ul hidden ")],
		["disabled", list("No results").replace('id="o"', 'id="o" aria-disabled="true"')],
		["in a link", list("Partner").replace("<ul", '<a href="https://other.test/"><ul')],
		["holding a link role", list('<span role="link">Partner</span>')],
		["named by a picture", list('<img alt="Delete"> acme')],
		[
			"named by another element",
			`<b id="n">Delete</b>${list("acme").replace('id="o"', 'id="o" aria-labelledby="n"')}`,
		],
	])("Enter on a suggestion %s asks", async (_label, html) => {
		expect((await press(html, "x")).asks).toHaveLength(1);
	});
	it("a focused button, checkbox or link is not judged by the page's facts alone", async () => {
		for (const html of [
			'<b id="l">Delete</b><button id="x" type="button" aria-labelledby="l"></button>',
			'<button id="x" type="button"><img alt="Send"></button>',
			'<form method="post"><input id="x" type="checkbox"><button>Pay</button></form>',
		]) {
			expect((await press(html, "x")).asks).toMatchObject([{ reason: "unknown-element" }]);
		}
	});
	it.each([
		'<form><input id="x" placeholder="Send a message"><button></button></form>',
		'<form><input id="x" title="Reply to Anna"><button></button></form>',
		'<form method="get" action="/pay"><textarea id="x" placeholder="Rispondi a Anna"></textarea><button></button></form>',
	])("Enter in a field named only by its placeholder or title asks: %s", async (html) => {
		expect((await press(html, "x")).asks).toHaveLength(1);
		expect(
			(await press(html.replace(/(placeholder|title)="[^"]*"/, 'placeholder="Search"'), "x")).asks
		).toHaveLength(0);
	});
	it("Enter asks where it may send", async () => {
		expect((await press(list("New York").replace('id="o"', ""), "x")).asks).toHaveLength(1);
		expect((await press(`<form method="post">${list("New York")}</form>`, "x")).asks).toHaveLength(
			1
		);
		expect((await press('<input id="x">', "x")).asks).toMatchObject([{ reason: "submit" }]);
		const amount = '<form method="post"><input id="x" type="number"><button>Go</button></form>';
		expect((await press(amount, "x")).asks).toMatchObject([{ reason: "submit" }]);
		expect((await press('<button id="x">Pay</button>', "x", "Space")).asks).toHaveLength(1);
	});
	it("Enter on a list that takes no typing asks: it may run the highlighted choice", async () => {
		const html =
			'<div id="x" tabindex="0" role="combobox" aria-haspopup="listbox" aria-expanded="true" aria-activedescendant="o" aria-label="Actions"></div><ul role="listbox"><li role="option" id="o">Delete project</li></ul>';
		expect((await press(html, "x")).asks).toHaveLength(1);
	});
	it("Enter goes by the remembered focus when the page cannot say, and asks for a list", async () => {
		const list = factsOf(
			'<button type="button" id="x" role="combobox" aria-haspopup="dialog" aria-label="Choose card">x</button>',
			"#x"
		);
		const { h } = taskHarness({ e1: list });
		h.state.focus = "e1";
		await h.judge("browser_press_key", { key: "Enter" });
		expect(h.asks).toHaveLength(1);
	});
	it("Enter with nothing it can name focused still asks", async () => {
		for (const [html, id] of [
			["<p>x</p>", ""],
			['<iframe id="x"></iframe>', "x"],
			['<div id="x" tabindex="0">chat</div>', "x"],
			['<my-pay id="x" tabindex="0"></my-pay>', "x"],
		]) {
			expect((await press(html, id)).asks).toMatchObject([{ reason: "unknown-element" }]);
		}
	});
	it("an image named activeElement does not stand in for the focus", () => {
		expect(focusOf('<img name="activeElement"><button id="x">Pay</button>', "x")).toMatchObject({
			tag: "button",
		});
	});
	it("a number field in a form that posts asks from the snapshot's focus too", async () => {
		const h = harness(
			{},
			{
				e9: factsOf(
					'<form method="post"><input id="x" type="number"><button>Go</button></form>',
					"#x"
				),
			}
		);
		h.see(page(SHOP, '- spinbutton "Amount" [active] [ref=e9]'));
		await h.judge("browser_press_key", { key: "Enter" });
		expect(h.asks).toMatchObject([{ reason: "submit" }]);
	});
});

describe("the card's title", () => {
	it("is in the user's language, with plain quotes", async () => {
		const { h, click } = taskHarness({ e1: { tag: "button", label: 'Elimina "Partenza"' } });
		await runWithLocale("it", FORMS, () => click());
		expect(h.asks[0].sentence).toBe(`Clic su "Elimina 'Partenza'" in app.example.com`);
	});
});

// ----- what a click lands on, and where an address leads ------------------------------------

/** jsdom has no layout: boxes come from `data-rect="left,top,width,height"`, 600px are on screen. */
const LAYOUT = `
  const box = (n) => { const r = n.getAttribute('data-rect'); if (!r) return null;
    const [left, top, width, height] = r.split(',').map(Number);
    return { left, top, width, height, right: left + width, bottom: top + height }; };
  Element.prototype.getClientRects = function () { const r = box(this); return r ? [r] : []; };
  Document.prototype.elementFromPoint = function (x, y) {
    if (y > 600) return null;
    const hit = Array.from(this.querySelectorAll('[data-rect]')).filter((n) => {
      const r = box(n); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; });
    return hit.length ? hit[hit.length - 1] : null;
  };`;

const AWAY = "https://other.test/x";
const POSTED = '<form id="f" method="post" action="/save"></form>';

describe("a submit control inside the clicked element", () => {
	const laid = (html: string) => factsOf(POSTED + html, "#x", FORMS, false, LAYOUT);
	const link = (inner: string, top = 0) =>
		`<a id="x" href="${AWAY}" data-rect="0,${top},200,50">${inner}</a>`;
	const off = 2000;

	it.each([
		["a button in a link", link('<button form="f" data-rect="0,0,200,50">Go</button>')],
		["an image input in a link", link('<input type="image" form="f" data-rect="0,0,200,50">')],
		[
			"a label of a submit button in a link",
			'<button id="b" form="f">s</button>' +
				link('<label for="b" data-rect="0,0,200,50">Go</label>'),
		],
		[
			"a label of a submit button in a div",
			'<button id="b" form="f">s</button><div id="x" data-rect="0,0,200,50">' +
				'<label for="b" data-rect="0,0,200,50">Go</label></div>',
		],
		[
			"a button in a div that is off screen",
			`<div id="x" data-rect="0,${off},200,50"><button form="f" data-rect="0,${off},200,50">Go</button></div>`,
		],
	])("%s submits, and asks", async (_label, html) => {
		const facts = laid(html);
		expect(facts).toMatchObject({ submits: true, method: "post" });
		expect(await cards(facts)).toMatchObject([{ reason: "submit" }]);
	});

	it.each([0, off])("a card with a submit button only in its corner opens unasked", async (top) => {
		const facts = laid(
			`<div id="x" data-rect="0,${top},400,200">card<button form="f" data-rect="350,${top + 170},50,30">Go</button></div>`
		);
		expect(facts).toMatchObject({ submits: false });
		expect(await cards(facts)).toHaveLength(0);
	});
});

describe("Alt with a click on a link downloads it", () => {
	const facts = { tag: "a", label: "Report", href: "/r", linkHost: "app.example.com" };

	it("asks as a download, and only with Alt", async () => {
		const { h } = taskHarness({ e1: facts });
		expect(await h.judge("browser_click", { target: "e1" })).toEqual({ allow: true });
		expect(await h.judge("browser_click", { target: "e1", modifiers: ["Shift"] })).toEqual({
			allow: true,
		});
		expect(h.asks).toHaveLength(0);
		expect(await h.judge("browser_click", { target: "e1", modifiers: ["Alt"] })).toEqual({
			allow: true,
		});
		expect(h.asks).toMatchObject([{ reason: "download" }]);
	});

	it("is nothing on an element with no address", async () => {
		const { h } = taskHarness({ e1: { tag: "div", label: "Row" } });
		await h.judge("browser_click", { target: "e1", modifiers: ["Alt"] });
		expect(h.asks).toHaveLength(0);
	});
});

describe("a link sent with another method than GET", () => {
	it.each([
		["data-method", '<a id="x" href="/items/1" data-method="DELETE">Go</a>'],
		["data-turbo-method", '<a id="x" href="/items/1" data-turbo-method="post">Go</a>'],
		["on a link inside", '<div id="x"><a href="/i" data-method="patch">Go</a></div>'],
	])("%s submits", async (label, html) => {
		// The link inside is what the click lands on: give both a box.
		const laid =
			label === "on a link inside"
				? factsOf(
						html.replace(/<(div|a)([^>]*)>/g, '<$1$2 data-rect="0,0,100,40">'),
						"#x",
						FORMS,
						false,
						LAYOUT + "document.querySelector('#x a').setAttribute('data-rect', '0,0,100,40');"
					)
				: factsOf(html, "#x");
		expect(await cards(laid)).toMatchObject([{ reason: "submit" }]);
	});

	it("get is a plain link", async () => {
		expect(await clicked('<a id="x" href="/items/1" data-method="GET">Go</a>')).toHaveLength(0);
	});

	it("keeps the link's host for the deny list", async () => {
		const facts = factsOf(`<a id="x" href="${AWAY}" data-method="post">Go</a>`, "#x");
		const { h, click } = taskHarness({ e1: facts });
		h.deps.rules = { allow: [], deny: ["other.test"] };
		expect(await click()).toMatchObject({ allow: false });
	});
});

describe("an address with no scheme is judged as the browser opens it", () => {
	const tools: [string, (url: string) => [string, Record<string, unknown>]][] = [
		["browser_navigate", (url) => ["browser_navigate", { url }]],
		["a new tab", (url) => ["browser_tabs", { action: "new", url }]],
	];
	it.each(tools)("%s: the deny list sees the host", async (_label, call) => {
		for (const [url, host] of [
			["evil.test", "evil.test"],
			["evil.test/a?b=1", "evil.test"],
			["evil.test:8080/a", "evil.test"],
			["localhost:3000/admin", "localhost"],
			["127.0.0.1", "127.0.0.1"],
		]) {
			const h = harness({ rules: { allow: [], deny: [host] } });
			expect(await h.judge(...call(url))).toMatchObject({
				allow: false,
				message: expect.stringContaining(host),
			});
		}
		// Nothing is resolved against the page: "/orders" is the host "orders".
		const h = harness({ rules: { allow: [], deny: ["orders"] } });
		expect(await h.judge(...call("/orders"))).toMatchObject({ allow: false });
	});
});

describe("long addresses", () => {
	const long = "a".repeat(3000);

	it("a plain link with a long address opens unasked, and keeps its host", async () => {
		const facts = factsOf(`<a id="x" href="https://other.test/${long}">Go</a>`, "#x");
		expect((facts.href as string).length).toBe(2048);
		expect(facts.linkHost).toBe("other.test");
		expect(await cards(facts)).toHaveLength(0);
		const { h, click } = taskHarness({ e1: facts });
		h.deps.rules = { allow: [], deny: ["other.test"] };
		expect(await click()).toMatchObject({ allow: false });
	});

	it("an address over the limit of hrefUrl keeps the host its base gives it", async () => {
		const facts = factsOf(
			`<base href="https://other.test/${"b".repeat(5000)}/"><a id="x" href="page">Go</a>`,
			"#x"
		);
		expect(facts).toMatchObject({ hrefUrl: "", linkHost: "other.test" });
		const { h, click } = taskHarness({ e1: facts });
		h.deps.rules = { allow: [], deny: ["other.test"] };
		expect(await click()).toMatchObject({ allow: false });
	});

	it.each([
		[
			"a link",
			(end: string) => `<a id="x" href="https://app.example.com/${long}${end}">Delete</a>`,
		],
		[
			"a form action",
			(end: string) =>
				`<form method="post" action="https://app.example.com/${long}${long}${end}"><button id="x">Go</button></form>`,
		],
	])("the recheck tells two long addresses of %s apart", async (_label, html) => {
		for (const [second, allowed] of [
			["1", true],
			["2", false],
		] as const) {
			const { h, click } = taskHarness({ e1: factsOf(html("1"), "#x") });
			h.deps.approve = async (ask) => {
				h.asks.push(ask);
				h.facts.e1 = factsOf(html(second), "#x");
				return { verdict: "approved", id: "a" };
			};
			expect(await click()).toMatchObject({ allow: allowed });
			// Not offered again: the address could not be read whole.
			expect(h.asks[0].taskScope).toBeUndefined();
		}
	});
});

describe("an SVG link named by xlink:href", () => {
	const SVG = `
	  Object.defineProperty(SVGElement.prototype, 'href', { get() {
	    return { baseVal: this.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '' }; } });`;

	it.each(["#x", "text"])("is read as a link (clicked: %s)", async (selector) => {
		const html = `<svg><a id="x" xlink:href="${AWAY}"><text>Go</text></a></svg>`;
		const facts = factsOf(html, selector, FORMS, false, SVG);
		expect(facts).toMatchObject({ tag: "a", href: AWAY, linkHost: "other.test" });
		const { h, click } = taskHarness({ e1: facts });
		h.deps.rules = { allow: [], deny: ["other.test"] };
		expect(await click()).toMatchObject({ allow: false });
	});
});

describe("the deny list within the tab's own site", () => {
	const deny = { allow: [], deny: ["admin.example.com"] };
	const post = {
		tag: "button",
		type: "submit",
		form: true,
		submits: true,
		method: "post",
		actionHost: "admin.example.com",
		actionUrl: "https://admin.example.com/x",
	};

	it.each<[string, Record<string, unknown>]>([
		[
			"a link to a listed subdomain",
			{
				tag: "a",
				label: "Admin",
				href: "https://admin.example.com/",
				linkHost: "admin.example.com",
			},
		],
		["a form sent to a listed subdomain", post],
		[
			"a frame of a listed subdomain",
			{ tag: "button", label: "Show", pageUrl: "https://admin.example.com/f", top: false },
		],
	])("%s is refused, and the refusal names it", async (_label, facts) => {
		const h = harness({ rules: deny }, { e1: facts });
		expect(await h.judge("browser_click", { target: "e1" })).toMatchObject({
			allow: false,
			message: expect.stringContaining("admin.example.com is on"),
		});
		expect(h.asks).toHaveLength(0);
	});

	it("typing Enter into its form is refused too", async () => {
		const field = { ...post, tag: "input", type: "text", submits: false, formSubmit: true };
		const h = harness({ rules: deny }, { e1: field });
		expect(await h.judge("browser_type", { target: "e1", text: "x", submit: true })).toMatchObject({
			allow: false,
		});
	});

	it("leaves the card and the allow list as they were", async () => {
		const h = harness({}, { e1: post });
		await h.judge("browser_click", { target: "e1" });
		expect(h.asks).toMatchObject([{ reason: "submit", site: "shop.example.com" }]);
	});
});

describe("a form on a page whose address is not known", () => {
	const form = {
		tag: "button",
		type: "submit",
		form: true,
		submits: true,
		method: "get",
		actionHost: "other.test",
		actionUrl: "https://other.test/s",
	};

	it.each([
		["no address at all", { pageUrl: "" }],
		["another document's site", { pageUrl: "https://app.example.com/a" }],
	])("is compared with what is known (%s)", async (_label, over) => {
		const h = harness({}, { e1: { ...form, ...over } });
		h.state.pageUrl = undefined;
		h.state.lastSite = undefined;
		await h.judge("browser_click", { target: "e1" });
		expect(h.asks).toMatchObject([{ reason: "new-domain" }]);
	});
});

describe("opening another site under Plan, and a search sent to another site", () => {
	it("Plan reads another site like any other", async () => {
		const h = harness({ ceiling: "plan" });
		expect(await h.judge("browser_navigate", { url: "https://evil.test/" })).toEqual({
			allow: true,
		});
		expect(await h.judge("browser_tabs", { action: "new", url: "https://evil.test/" })).toEqual({
			allow: true,
		});
		expect(h.asks).toHaveLength(0);
	});

	it("Enter in a search sent to another site asks", async () => {
		const h = harness(
			{},
			{
				e8: {
					tag: "input",
					type: "search",
					form: true,
					method: "get",
					searchBox: true,
					actionHost: "www.google.com",
					actionUrl: "https://www.google.com/search",
				},
			}
		);
		await h.judge("browser_type", { target: "e8", text: "x", submit: true });
		expect(h.asks).toMatchObject([{ reason: "new-domain" }]);
	});
});

describe("the clicked point is the one the browser clicks", () => {
	const form = (button: string) =>
		`<form method="post" action="/save"></form>`.replace("<form", '<form id="f"') + button;
	const button = (rect: string) => `<button form="f" data-rect="${rect}">Go</button>`;
	const link = (rect: string, inner: string, style = "display:block") =>
		`<a id="x" href="${AWAY}" style="${style}" data-rect="${rect}">${inner}</a>`;
	const read = (html: string, setup = "") =>
		factsOf(form(html), "#x", FORMS, false, LAYOUT + setup);

	it("takes a block's own box inside an inline link", () => {
		const block = `<div style="display:block" data-rect="0,0,200,50">${button("0,0,200,50")}</div>`;
		expect(read(link("0,0,800,50", block, "display:inline"))).toMatchObject({ submits: true });
	});

	// jsdom lays out no text either: a text run's box is its parent's `data-text`.
	const TEXT = `
		Range.prototype.getClientRects = function () {
			const r = this.startContainer.parentNode.getAttribute?.("data-text");
			if (!r) return [];
			const [left, top, width, height] = r.split(",").map(Number);
			return [{ left, top, width, height, right: left + width, bottom: top + height }];
		};`;
	const inline = (rect: string, inner: string, text: string) =>
		`<a id="x" href="${AWAY}" style="display:inline" data-rect="${rect}" data-text="${text}">${inner}</a>`;
	const small = (rect: string) =>
		`<button form="f" style="display:inline-block" data-rect="${rect}">Go</button>`;

	it("takes the first of an inline link's contents: a button before text", () => {
		const html = inline("0,0,200,20", `${small("0,0,60,20")} Product name`, "60,0,140,20");
		expect(read(html, TEXT)).toMatchObject({ submits: true });
	});

	it("takes the first of an inline link's contents: text before a button", () => {
		const html = inline("0,0,240,20", `Name ${small("40,0,200,20")}`, "0,0,40,20");
		expect(read(html, TEXT)).toMatchObject({ submits: false });
	});

	it("takes a block's box inside a component's shadow root", () => {
		const html = inline(
			"0,0,800,40",
			'<span id="h" style="display:inline" data-rect="0,0,800,40"></span>',
			""
		);
		const facts = factsOf(
			html,
			"#x",
			FORMS,
			false,
			`${LAYOUT}
			ShadowRoot.prototype.elementFromPoint = Document.prototype.elementFromPoint;
			document.querySelector("#h").attachShadow({ mode: "open" }).innerHTML =
				'<form method="post" action="/save" style="display:block" data-rect="0,0,200,40">' +
				'<button style="display:inline-block" data-rect="0,0,200,40">Go</button></form>';`
		);
		expect(facts).toMatchObject({ submits: true });
	});

	it("takes the contents' boxes of a display:contents element", () => {
		const html = `<a id="x" href="${AWAY}" style="display:contents">${small("0,0,200,40")} tail</a>`;
		expect(read(html, TEXT)).toMatchObject({ submits: true });
	});

	it("gives an inline element a box of its own only when it holds nothing", () => {
		const block = `<div style="display:block" data-rect="0,20,200,40">${small("0,20,200,40")}</div>`;
		const padded = (inner: string) =>
			link(
				"0,0,800,60",
				`<span style="display:inline" data-rect="0,0,16,17">${inner}</span>${block}`,
				"display:inline"
			);
		expect(read(padded('<span style="display:none"></span>'))).toMatchObject({ submits: true });
		expect(read(padded(""))).toMatchObject({ submits: false });
	});

	it("takes the middle of what the window shows of a tall element", () => {
		expect(read(link("0,0,400,3000", button("100,360,200,60")))).toMatchObject({ submits: true });
	});

	it("scrolls the element into view first, shadow roots included", () => {
		const facts = factsOf(
			'<div id="x" data-rect="0,2000,300,60"></div>',
			"#x",
			FORMS,
			false,
			`${LAYOUT}
			ShadowRoot.prototype.elementFromPoint = Document.prototype.elementFromPoint;
			const root = document.querySelector("#x").attachShadow({ mode: "open" });
			root.innerHTML = '<form method="post" action="/save"><button data-rect="0,2000,300,60">Go</button></form>';
			Element.prototype.scrollIntoViewIfNeeded = function () {
				for (const n of [this, ...this.shadowRoot.querySelectorAll("[data-rect]")]) {
					n.setAttribute("data-rect", "0,300,300,60");
				}
			};`
		);
		expect(facts).toMatchObject({ submits: true, method: "post" });
	});

	it.each([
		["a button at the left edge", link("0,0,600,60", button("0,0,50,60"))],
		["a submit only at a tall link's true centre", link("0,0,400,3000", button("100,1470,200,60"))],
	])("asks nothing for %s, which the click misses", async (_label, html) => {
		const facts = read(html);
		expect(facts).toMatchObject({ submits: false });
		expect(await cards(facts)).toHaveLength(0);
	});

	it("reads without getComputedStyle too", () => {
		const facts = read(
			link("0,0,200,50", button("0,0,200,50")),
			"window.getComputedStyle = undefined;"
		);
		expect(facts).toMatchObject({ submits: true });
	});
});

describe("data-method is a send only as the script libraries read it", () => {
	it.each([
		["another value on the link", '<a id="x" href="/i" data-method="ajax">Go</a>'],
		["another value on a button", '<button id="x" type="button" data-method="zoomTo">Go</button>'],
		["a mere ancestor", '<div data-method="delete"><button id="x" type="button">Go</button></div>'],
	])("%s runs", async (_label, html) => {
		expect(await clicked(html)).toHaveLength(0);
	});
});

describe("a link inside the clicked element", () => {
	const inside = (html: string) => factsOf(html, "#x", FORMS, false, LAYOUT);
	const a = (rect: string, inner = "Go", more = "") =>
		`<a href="${AWAY}" data-rect="${rect}" ${more}>${inner}</a>`;
	const shapes: [string, string][] = [
		["div > a", `<div id="x" data-rect="0,0,300,40">${a("0,0,300,40")}</div>`],
		["li > a", `<ul><li id="x" data-rect="0,0,300,40">${a("0,0,300,40")}</li></ul>`],
		[
			"a stretched link",
			`<div id="x" data-rect="0,0,300,200"><h3>${a("0,0,60,20", '<span data-rect="0,0,300,200"></span>')}</h3></div>`,
		],
	];

	it.each(shapes)("%s: gives the address and nothing else", async (_label, html) => {
		const facts = inside(html);
		expect(facts).toMatchObject({ href: AWAY, linkHost: "other.test", role: "", clickOnly: "" });
		expect(await cards(facts)).toHaveLength(0);
		const { h, click } = taskHarness({ e1: facts });
		h.deps.rules = { allow: [], deny: ["other.test"] };
		expect(await click()).toMatchObject({ allow: false });
	});

	it("asks for a download link inside", async () => {
		const facts = inside(
			`<div id="x" data-rect="0,0,300,40"><a href="/r" download data-rect="0,0,300,40">Get</a></div>`
		);
		expect(await cards(facts)).toMatchObject([{ reason: "download" }]);
	});

	it("is not read from where the click does not land", () => {
		const facts = inside(`<div id="x" data-rect="0,0,600,200">card ${a("0,0,40,20")}</div>`);
		expect(facts).toMatchObject({ href: null, linkHost: "" });
	});
});
