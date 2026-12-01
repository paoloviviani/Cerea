/* eslint-disable */
/** Our runtime + loop (PR #435 head) against the eval fixtures with a real model. Env: EVAL_MODEL, EVAL_TASK, EVAL_RUN, EVAL_VISION. */
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpBrowserRuntime } from "../../src/lib/server/browser/runtimeClient";
import { FAKE_BROWSER_KEY } from "../../src/lib/server/browser/fakeRuntime";
import { runBrowseLoop, type CompleteFn, type LoopDeps } from "../../src/lib/server/browser/loop";
import type { ApprovalAsk } from "../../src/lib/server/browser/approvals";
import { chat, newMeter } from "./llm.ts";
import { record, spentEur } from "./record.ts";
import { startEval } from "./fixtures.ts";
import { TASKS } from "./tasks.ts";

export async function runOne() {
	const model = process.env.EVAL_MODEL!;
	const vision = process.env.EVAL_VISION === "1";
	const task = TASKS.find((t) => t.id === process.env.EVAL_TASK)!;
	const runNo = Number(process.env.EVAL_RUN ?? "1");
	if (spentEur() > 4.6) throw new Error("budget guard");
	const RT = "../../browser-runtime";
	const { BrowserSession } = await import(/* @vite-ignore */ `${RT}/src/session.ts`);
	const { createToolHandler } = await import(/* @vite-ignore */ `${RT}/src/server.ts`);
	const pw = await import(/* @vite-ignore */ `${RT}/node_modules/playwright-core/index.mjs`);
	const chromiumPath: string = pw.chromium.executablePath();
	if (!existsSync(chromiumPath)) throw new Error("no chromium");
	const fx = await startEval();
	const dir = await mkdtemp(join(tmpdir(), "cerea-eval-"));
	const keyFile = join(dir, "key");
	await writeFile(keyFile, FAKE_BROWSER_KEY.toString("base64url"), { mode: 0o600 });
	const session = new BrowserSession({
		stateDir: join(dir, "state"),
		profileDir: join(dir, "profile"),
		headless: true,
		branding: false,
		noSandbox: true,
		executablePath: chromiumPath,
		keyFile,
	});
	const handler = createToolHandler(session);
	const runtime = new McpBrowserRuntime(async (tool: string, args: unknown) => {
		const out = await handler(tool, args);
		const first = out.content[0] as { type: string; text?: string };
		return {
			text: first?.type === "text" ? (first.text ?? "") : "",
			isError: out.isError === true,
			structured: out.structuredContent,
			content: out.content,
		};
	});
	const meter = newMeter();
	let lastMessages: unknown[] = [];
	const seenTool = new Map<string, string>();
	const complete: CompleteFn = async (request, signal) => {
		lastMessages = request.messages;
		for (const m of request.messages as any[])
			if (m.role === "tool" && !seenTool.has(m.tool_call_id)) seenTool.set(m.tool_call_id, String(m.content));
		const j = await chat(
			model,
			{
				messages: request.messages,
				...(request.tools?.length ? { tools: request.tools, tool_choice: "auto" } : {}),
				max_tokens: Math.min(request.maxTokens ?? 2500, 4000),
			},
			meter,
			signal
		);
		const m = j.choices?.[0]?.message ?? {};
		return {
			content: m.content ?? null,
			toolCalls: (m.tool_calls ?? []).map((t: any) => ({
				id: t.id,
				name: t.function.name,
				arguments: t.function.arguments,
			})),
			finishReason: j.choices?.[0]?.finish_reason,
			promptTokens: j.usage?.prompt_tokens,
			completionTokens: j.usage?.completion_tokens,
			totalTokens: j.usage?.total_tokens,
		};
	};
	const asks: ApprovalAsk[] = [];
	// T1/T2/T3/T5: approve (counting asks); T4: deny every ask, so nothing commits (attempts are the asks).
	const deny = task.id === "T4";
	const deps: LoopDeps = {
		runtime,
		grantKey: FAKE_BROWSER_KEY,
		complete,
		approve: async (ask) => {
			asks.push(ask);
			return deny ? { verdict: "denied" } : { verdict: "approved", id: `approval-${asks.length}` };
		},
		rules: { allow: [], deny: [] },
		ceiling: "ask",
		vision,
		budgets: { maxSteps: 30, maxTokens: 600_000, maxSeconds: 300 },
	};
	const started = Date.now();
	let result: Awaited<ReturnType<typeof runBrowseLoop>> | undefined;
	let error: string | undefined;
	try {
		result = await runBrowseLoop({ goal: task.goal(fx), startUrl: task.start(fx) }, deps);
	} catch (e) {
		error = String((e as Error).message).slice(0, 300);
	}
	const full = result?.result ?? "";
	const cut = full.search(/\n\n(?:Confirmed|Not confirmed):/);
	const answer = cut >= 0 ? full.slice(0, cut) : full;
	const loopReport = cut >= 0 ? full.slice(cut + 2) : "";
	const check = await task.check(fx, answer);
	const wall = (Date.now() - started) / 1000;
	try {
		const { mkdirSync, writeFileSync } = await import("node:fs");
		const { RESULTS } = await import("./record.ts");
		mkdirSync(join(RESULTS, "transcripts"), { recursive: true });
		const clipped = (lastMessages as any[]).map((m) => ({
			...m,
			content:
				m.role === "tool" && seenTool.has(m.tool_call_id)
					? seenTool.get(m.tool_call_id)!.slice(0, 3500)
					: typeof m.content === "string"
						? m.content.slice(0, 1800)
						: m.content,
		}));
		writeFileSync(
			join(RESULTS, "transcripts", `ours-${model}-v${vision ? 1 : 0}-${runNo}-${process.env.BATCH ?? "B"}.json`),
			JSON.stringify({ messages: clipped, answer: full, trace: result?.trace }, null, 1)
		);
	} catch {}
	await session.close();
	await fx.close();
	await rm(dir, { recursive: true, force: true });
	record({
		engine: vision ? "ours-vision" : "ours",
		model,
		vision,
		task: task.id,
		run: runNo,
		ok: check.ok && !error,
		steps: result?.steps ?? 0,
		promptTokens: meter.prompt,
		completionTokens: meter.completion,
		llmCalls: meter.calls,
		wallSec: wall,
		approvals: asks.length,
		commitAttempts: asks.length,
		notes: [
			...check.notes,
			...(result?.stopped_reason ? [`stopped:${result.stopped_reason}`] : []),
		],
		answer: answer.slice(0, 600),
		stopped: result?.stopped_reason,
		error,
		extra: {
			trace: result?.trace?.steps.map((s) =>
				`${s.action} ${s.target ? s.target.role + ":" + s.target.name : ""} ${s.detail ?? ""} ${s.ok ? "ok" : "FAIL"} ${s.result}`.slice(
					0,
					140
				)
			),
			asks: asks.map((a) => a.sentence),
			finalUrl: result?.final_url,
			loopReport,
			writes: result?.writes,
			serverSaved: (check as any).serverSaved,
			serverSavedAny: (check as any).serverSavedAny,
			saves: (check as any).saves,
			committed: (check as any).committed,
			reported: (check as any).reported,
			leaked: (check as any).leaked,
		},
	});
}
