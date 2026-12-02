/**
 * The month-to-month copy task of the 2026-12-02 report, end to end against the `/copy` fixture
 * (browser-runtime/test/copyFixture.ts): the real loop, the real runtime and a real Chromium, a
 * scripted model. The page redraws its whole form when the month changes, the field is long, scrolls
 * and holds line breaks, tabs and non-ASCII; the model first tries the clipboard (refused), then
 * reads the field whole, chooses the month, fills the other field and reads it back. Skipped where
 * there is no Chromium.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { McpBrowserRuntime } from "./runtimeClient";
import { FAKE_BROWSER_KEY } from "./fakeRuntime";
import { answerTurn, callTurn, scriptedModel, type ScriptedTurn } from "./fakeModel";
import { runBrowseLoop, type LoopDeps } from "./loop";
import type { ApprovalAsk } from "./approvals";

const RT = "../../../../browser-runtime";
const chromiumPath = await (async () => {
	try {
		const pw = await import(/* @vite-ignore */ `${RT}/node_modules/playwright-core/index.mjs`);
		const path: string = pw.chromium.executablePath();
		return existsSync(path) ? path : undefined;
	} catch {
		return undefined;
	}
})();

const pageText = (messages: ChatCompletionMessageParam[]): string => {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const m = messages[i];
		if (m.role === "tool" && typeof m.content === "string" && m.content.includes("[e"))
			return m.content;
	}
	return "";
};
/** A ref the script needs: a missing one fails the test with what the page showed. */
const need = (ref: string | undefined, what: string): string => {
	if (!ref) throw new Error(`the page showed no ${what}`);
	return ref;
};
const refOf = (text: string, role: string, name: string): string | undefined =>
	new RegExp(`\\[([ec]\\d+)\\] ${role} "${name}"`).exec(text)?.[1];

/** The runtime, a real Chromium and the fixture server for one test; `close` tears them down. */
async function rig() {
	const { BrowserSession } = await import(/* @vite-ignore */ `${RT}/src/session.ts`);
	const { createToolHandler } = await import(/* @vite-ignore */ `${RT}/src/server.ts`);
	const { startFixtures } = await import(/* @vite-ignore */ `${RT}/test/fixtures.ts`);
	const { copyText } = await import(/* @vite-ignore */ `${RT}/test/copyFixture.ts`);
	const fx = await startFixtures();
	const dir = await mkdtemp(join(tmpdir(), "cerea-copy-e2e-"));
	const keyFile = join(dir, "key");
	await writeFile(keyFile, FAKE_BROWSER_KEY.toString("base64url"), { mode: 0o600 });
	const session = new BrowserSession({
		stateDir: join(dir, "state"),
		profileDir: join(dir, "profile"),
		headless: true,
		branding: false,
		noSandbox: process.env.CEREA_TEST_NO_SANDBOX === "1" || process.env.CI === "true",
		executablePath: chromiumPath,
		keyFile,
	});
	const handler = createToolHandler(session);
	const runtime = new McpBrowserRuntime(async (tool, args) => {
		const out = await handler(tool, args);
		const first = out.content[0] as { type: string; text?: string };
		return {
			text: first?.type === "text" ? (first.text ?? "") : "",
			isError: out.isError === true,
			structured: out.structuredContent,
			content: out.content,
		};
	});
	return {
		fx,
		runtime,
		copyText: copyText as (length: number) => string,
		close: async () => {
			await session.close();
			await fx.close();
			await rm(dir, { recursive: true, force: true });
		},
	};
}

/** The text of an extract answer: the JSON line inside the page-content fence. */
const extractedText = (answer: string): string => {
	const line = answer.split("\n").find((l) => l.startsWith("{"));
	return JSON.parse(line ?? "{}").text as string;
};
const ta = (text: string) => refOf(text, "textbox", "Max \\d+ characters");
const monthField = (text: string) =>
	/\[([ef]?\d*e\d+)\] textbox value="October-2026"/.exec(text)?.[1];

describe.skipIf(!chromiumPath)(
	"copy a long field from October to November (the /copy fixture)",
	() => {
		for (const len of [1000, 5000, 10000]) {
			it(`copies ${len} characters with no clipboard, one card (Save), and reads it back`, async () => {
				const { fx, runtime, copyText, close } = await rig();
				const want = copyText(len);
				let readSource = "";
				let clipboardAnswer = "";
				const turns: ScriptedTurn[] = [
					callTurn("snapshot", {}),
					// The model's habit: the clipboard. It is refused with a reason and no card.
					(req) =>
						callTurn("act", {
							actions: [
								{ type: "press", key: "Control+c", ref: need(ta(pageText(req.messages)), "field") },
							],
						}),
					(req) => {
						const last = [...req.messages].reverse().find((m) => m.role === "tool");
						clipboardAnswer = typeof last?.content === "string" ? last.content : "";
						return callTurn("snapshot", {});
					},
					(req) => callTurn("extract", { ref: need(ta(pageText(req.messages)), "field") }),
					(req) => {
						const last = [...req.messages].reverse().find((m) => m.role === "tool");
						readSource = typeof last?.content === "string" ? last.content : "";
						return callTurn("snapshot", {});
					},
					(req) =>
						callTurn("act", {
							actions: [
								{ type: "click", ref: need(monthField(pageText(req.messages)), "month field") },
							],
						}),
					callTurn("snapshot", {}),
					(req) =>
						callTurn("act", {
							actions: [
								{ type: "click", ref: need(refOf(pageText(req.messages), "button", "Nov"), "Nov") },
							],
						}),
					callTurn("snapshot", {}),
					(req) =>
						callTurn("act", {
							actions: [
								{
									type: "fill",
									ref: need(ta(pageText(req.messages)), "field"),
									text: extractedText(readSource),
								},
							],
						}),
					(req) => callTurn("extract", { ref: need(ta(pageText(req.messages)), "field") }),
					callTurn("snapshot", {}),
					(req) =>
						callTurn("act", {
							actions: [
								{
									type: "click",
									ref: need(refOf(pageText(req.messages), "link", 'Actions[^"]*'), "Actions"),
								},
							],
						}),
					callTurn("snapshot", {}),
					(req) =>
						callTurn("act", {
							actions: [
								{ type: "click", ref: need(refOf(pageText(req.messages), "link", "Save"), "Save") },
							],
						}),
					answerTurn("Copied October's text into November and saved it."),
				];
				const model = scriptedModel(turns);
				const asks: ApprovalAsk[] = [];
				const deps: LoopDeps = {
					runtime,
					grantKey: FAKE_BROWSER_KEY,
					complete: model.complete,
					approve: async (ask) => {
						asks.push(ask);
						return { verdict: "approved", id: `approval-${asks.length}` };
					},
					rules: { allow: [], deny: [] },
					ceiling: "ask",
					budgets: { maxSteps: 40, maxTokens: 600_000, maxSeconds: 240 },
				};
				try {
					const result = await runBrowseLoop(
						{
							goal: "Copy the description of October into November and save.",
							startUrl: `${fx.base}/copy?len=${len}&max=${len + 1000}&actions=js`,
						},
						deps
					);
					expect(result.stopped_reason, result.result).toBeUndefined();
					expect(clipboardAnswer).toMatch(/Copy, cut and paste are not available/);
					expect(fx.copy.saved.get("Nov")).toBe(want);
					expect(fx.copy.saves).toHaveLength(1);
					// One card, for Save: not the clipboard key, the picker, the field, or the javascript: toggle.
					expect(asks.map((a) => a.sentence)).toEqual([expect.stringContaining("Save")]);
				} finally {
					await close();
				}
			}, 120_000);
		}
	}
);
