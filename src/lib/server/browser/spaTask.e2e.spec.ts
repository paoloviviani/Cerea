/**
 * The failed real task, end to end against a local fixture (no site is touched): "copy the
 * September description of one project into October, save, verify" on an AngularJS-like timesheet
 * app (browser-runtime/test/spaFixture.ts). The real browsing loop, the real MCP tool surface of the
 * runtime and a real Chromium; only the model is scripted, as a small policy that reads the pages the
 * way the sub-agent does (refs from the snapshot text, nothing hard-coded but the goal).
 *
 * Skipped, with its reason in the report, where there is no Chromium (the browser-runtime CI job
 * has one and runs it).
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
import { runBrowseLoop, type LoopDeps, type ModelTurn } from "./loop";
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
const firstUnnamedButton = (text: string): string | undefined =>
	/\[(e\d+)\] button(?! ")/.exec(text)?.[1];

describe.skipIf(!chromiumPath)("copy a timesheet description between months (the fixture)", () => {
	it("completes the task: opens the project by its name, copies the whole text, saves once, verifies", async () => {
		const { BrowserSession } = await import(/* @vite-ignore */ `${RT}/src/session.ts`);
		const { createToolHandler } = await import(/* @vite-ignore */ `${RT}/src/server.ts`);
		const { startFixtures } = await import(/* @vite-ignore */ `${RT}/test/fixtures.ts`);
		const { spaDescription } = await import(/* @vite-ignore */ `${RT}/test/spaFixture.ts`);
		const fx = await startFixtures();
		const dir = await mkdtemp(join(tmpdir(), "cerea-spa-e2e-"));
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

		const SEP = spaDescription("Alpha Platform", "2026-09");
		let failure: string | undefined;
		const stop = (why: string): ModelTurn => {
			failure = why;
			return answerTurn(why);
		};
		// What the scripted model does, in order. Each step reads the page the loop just showed it.
		const wait = (text: string) => callTurn("act", { actions: [{ type: "wait_for", text }] });
		const turns: ScriptedTurn[] = [
			wait("Alpha Platform"),
			callTurn("snapshot", {}),
			// Open the project: the name is its own target; an arrow only expands the row.
			(req) => {
				const text = pageText(req.messages);
				const name =
					refOf(text, "clickable", "Alpha Platform") ?? refOf(text, "link", "Alpha Platform");
				if (name) return callTurn("act", { actions: [{ type: "click", ref: name }] });
				const chevron = firstUnnamedButton(text);
				return chevron
					? callTurn("act", { actions: [{ type: "click", ref: chevron }] })
					: stop("cannot find the project");
			},
			() => {
				if (failure) return answerTurn(failure);
				return wait("Project Timesheet: Alpha Platform");
			},
			(req) => {
				const last = [...req.messages].reverse().find((m) => m.role === "tool");
				if (typeof last?.content === "string" && /did not appear|FAILED/.test(last.content))
					stop(
						"the project page did not open: only the expand arrow could be clicked, the name is not a link"
					);
				if (failure) return answerTurn(failure);
				return (req.tools ?? []).some((t) => t.function.name === "query")
					? callTurn("query", { selector: "textarea[name=ProjectShortDescription]" })
					: callTurn("snapshot", {});
			},
			// Read the September text whole, then go to October.
			(req) => {
				if (failure) return answerTurn(failure);
				const last = [...req.messages].reverse().find((m) => m.role === "tool");
				const body = typeof last?.content === "string" ? last.content : "";
				const whole = body.includes(SEP);
				if (!whole)
					return stop(
						"the description could not be read in full (the snapshot showed only its start)"
					);
				return callTurn("act", {
					actions: [{ type: "navigate", url: `${fx.base}/spa?d=1000#/timesheetEmployee` }],
				});
			},
			wait("Alpha Platform"),
			callTurn("snapshot", {}),
			(req) =>
				callTurn("act", {
					actions: [
						{
							type: "click",
							ref: need(refOf(pageText(req.messages), "textbox", "Month"), "Month"),
						},
					],
				}),
			callTurn("snapshot", {}),
			(req) =>
				callTurn("act", {
					actions: [
						{ type: "click", ref: need(refOf(pageText(req.messages), "button", "Oct"), "Oct") },
					],
				}),
			wait("Alpha Platform"),
			callTurn("snapshot", {}),
			(req) =>
				callTurn("act", {
					actions: [
						{
							type: "click",
							ref: need(
								refOf(pageText(req.messages), "clickable", "Alpha Platform"),
								"Alpha Platform"
							),
						},
					],
				}),
			// The header and the field are there: the model fills and saves at once, as the real run did.
			wait("Project Timesheet: Alpha Platform"),
			callTurn("snapshot", {}),
			(req) => {
				const text = pageText(req.messages);
				const field = /\[(e\d+)\] textbox "[^"]*"/.exec(text)?.[1];
				return callTurn("act", {
					actions: [{ type: "fill", ref: need(field, "field"), text: SEP }],
				});
			},
			callTurn("snapshot", {}),
			(req) =>
				callTurn("act", {
					actions: [
						{
							type: "click",
							ref: need(refOf(pageText(req.messages), "button", "Actions"), "Actions"),
						},
					],
				}),
			callTurn("snapshot", {}),
			(req) =>
				callTurn("act", {
					actions: [
						{
							type: "click",
							ref: need(refOf(pageText(req.messages), "clickable", "Save"), "Save"),
						},
					],
				}),
			// Verify: the toast, then the saved value read back from the server through a fresh load.
			wait("Successfully saved."),
			callTurn("act", {
				actions: [
					{ type: "navigate", url: `${fx.base}/spa?d=1000#/timesheetProject?id=1&month=2026-10` },
				],
			}),
			wait("Project Timesheet: Alpha Platform"),
			callTurn("query", { selector: "textarea[name=ProjectShortDescription]" }),
			answerTurn(
				"Copied the September description of Alpha Platform into October, saved it (the page showed Successfully saved.) and verified it by reopening the page."
			),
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
			budgets: { maxSteps: 60, maxTokens: 400_000, maxSeconds: 240 },
		};
		try {
			const result = await runBrowseLoop(
				{
					goal: "In Improve: copy the September short description of project Alpha Platform into October, save, and verify it saved.",
					startUrl: `${fx.base}/spa?d=1000#/timesheetEmployee`,
				},
				deps
			);
			console.log(
				"DEBUG",
				JSON.stringify(result.trace, null, 1),
				result.result,
				JSON.stringify(
					fx.spa.saves.map((s: { id: string; month: string; description: string }) => [
						s.id,
						s.month,
						s.description.length,
					])
				),
				asks.map((a) => a.sentence)
			);
			expect(failure, "the scripted model reached its goal").toBeUndefined();
			expect(result.stopped_reason).toBeUndefined();
			// The server holds the whole description under October, and nothing else changed.
			expect(fx.spa.descriptions.get("1:2026-10")).toBe(SEP);
			expect(fx.spa.saves).toHaveLength(1);
			// One approval card, for Save: not for the chevrons, the project, the picker or the field.
			expect(asks).toHaveLength(1);
			expect(asks[0].sentence).toMatch(/Save/);
			expect(result.result).toContain("verified");
			// The runtime's own record shows the project was opened by its name.
			expect(result.trace?.steps.some((s) => s.target?.name === "Alpha Platform")).toBe(true);
			expect(result.trace?.steps.filter((s) => !s.ok)).toEqual([]);
		} finally {
			await session.close();
			await fx.close();
			await rm(dir, { recursive: true, force: true });
		}
	}, 240_000);
});
