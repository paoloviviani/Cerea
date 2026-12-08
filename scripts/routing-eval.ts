/**
 * Routing eval (ADR 0136, C273): which body does a real model choose? ~30 requests, each with the
 * body it should get (native document, table, Markdown deck, HTML deck, Word, Excel, PowerPoint, PDF).
 * LOCAL ONLY, ON DEMAND, NEVER IN CI: it spends a real model's tokens.
 *
 * The model sees what a chat turn shows it: the artifact tool and the document tool (their real
 * descriptions and the document routing rule), a `load_skill` that returns the real built-in skill text,
 * and `ask_user_question`. It runs up to four steps per request; the first call that creates something
 * decides the body (`routingEval/cases.ts`). Nothing is executed, the model only chooses.
 *
 *   node scripts/routing-eval.ts --list           # the requests and expected bodies
 *   OPENAI_BASE_URL=... OPENAI_API_KEY=... MODEL=... \
 *     node scripts/routing-eval.ts                  # run all (or CASE=doc-memo,deck-roadmap)
 *   REPEAT=3 ...                                             # repeat each request, report per-run and overall
 *
 * Keys come from the environment (or `.env.local`), are never printed, and use an ephemeral key.
 * Output: a table, the hit rate, the misses; the transcript of every call is written to
 * eval-output/routing-<model>.json (not committed).
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import {
	ARTIFACT_TOOL_GUIDANCE,
	ARTIFACT_TOOL_POINTER,
} from "../src/lib/server/textGeneration/artifacts.ts";
import {
	CASES,
	bodyOf,
	tally,
	type Body,
	type ToolCall,
} from "../src/lib/server/textGeneration/routingEval/cases.ts";

const SKILLS = ["slides", "powerpoint", "word", "excel", "pdf"] as const;
const skillDir = (name: string) => `src/lib/server/skills/builtin/${name}/SKILL.md`;

function envFile(): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(".env.local")) return out;
	for (const line of readFileSync(".env.local", "utf8").split("\n")) {
		const i = line.indexOf("=");
		if (i < 0 || line.trim().startsWith("#")) continue;
		out[line.slice(0, i).trim()] = line
			.slice(i + 1)
			.trim()
			.replace(/^"|"$/g, "");
	}
	return out;
}

function description(name: string): string {
	const text = readFileSync(skillDir(name), "utf8");
	const m = /description:\s*>?\s*\n?([\s\S]*?)\n---/.exec(text);
	return (m?.[1] ?? "").replace(/\s+/g, " ").trim();
}

/** The doc_create description comes from the real tool when the document service is described by a fixture. */
const DOC_CREATE_DESCRIPTION =
	"Create a NEW Office file (Word, Excel, PowerPoint) or a structured PDF from a document spec. Use it only when an Office file is " +
	"what the person needs (they name Word, Excel, PowerPoint or an extension, want a template, formulas or a workbook, or a deck to " +
	"edit in PowerPoint); for a document to read here write a markdown artifact, for plain data a table artifact, for a deck to show " +
	"a Markdown slides artifact. The full spec of each format comes with that format's skill (load it with load_skill first).";

/** The artifact tool as a turn offers it: the real guidance text (with the routing rule), a compact schema. */
const artifactToolDefinition = {
	type: "function",
	function: {
		name: "artifact",
		description: `Create or edit a live artifact in the side panel. ${ARTIFACT_TOOL_GUIDANCE}`,
		parameters: {
			type: "object",
			properties: {
				command: { type: "string", enum: ["create", "update", "rewrite", "read"] },
				identifier: { type: "string" },
				type: {
					type: "string",
					enum: ["html", "react", "svg", "mermaid", "markdown", "code", "table", "slides"],
				},
				title: { type: "string" },
				content: { type: "string" },
				old_str: { type: "string" },
				new_str: { type: "string" },
			},
			required: ["command"],
		},
	},
};

const TOOLS = [
	artifactToolDefinition,
	{
		type: "function",
		function: {
			name: "doc_create",
			description: DOC_CREATE_DESCRIPTION,
			parameters: {
				type: "object",
				properties: {
					format: { type: "string", enum: ["docx", "xlsx", "pptx", "pdf"] },
					spec: { type: "object" },
					file_name: { type: "string" },
				},
				required: ["format", "spec"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "load_skill",
			description: `Load a skill's full instructions. Available skills: ${SKILLS.map((s) => `${s} (${description(s)})`).join("; ")}`,
			parameters: {
				type: "object",
				properties: { name: { type: "string", enum: [...SKILLS] } },
				required: ["name"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "ask_user_question",
			description: "Ask the user a question with a few options and wait for the answer.",
			parameters: {
				type: "object",
				properties: {
					question: { type: "string" },
					options: { type: "array", items: { type: "string" } },
				},
				required: ["question"],
			},
		},
	},
];

type Message = Record<string, unknown>;

async function step(base: string, key: string, model: string, messages: Message[]) {
	const res = await fetch(`${base.replace(/\/$/, "")}/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
		body: JSON.stringify({ model, messages, tools: TOOLS, tool_choice: "auto", max_tokens: 8000 }),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
	const json = (await res.json()) as {
		choices?: Array<{
			message?: {
				content?: string;
				tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
			};
		}>;
	};
	return json.choices?.[0]?.message ?? {};
}

async function runCase(base: string, key: string, model: string, prompt: string) {
	const system = `You are a helpful assistant in a chat app. ${ARTIFACT_TOOL_POINTER} Be brief.`;
	const messages: Message[] = [
		{ role: "system", content: system },
		{ role: "user", content: prompt },
	];
	const calls: ToolCall[] = [];
	for (let i = 0; i < 4; i++) {
		const reply = await step(base, key, model, messages);
		const toolCalls = reply.tool_calls ?? [];
		if (toolCalls.length === 0) break;
		messages.push({ role: "assistant", content: reply.content ?? "", tool_calls: toolCalls });
		for (const tc of toolCalls) {
			let args: Record<string, unknown> = {};
			try {
				args = JSON.parse(tc.function.arguments || "{}");
			} catch {
				/* a malformed call is recorded with no arguments */
			}
			const call = { name: tc.function.name, args };
			calls.push(call);
			let result = "Done.";
			if (call.name === "load_skill") {
				const name = String(args.name ?? "");
				result = (SKILLS as readonly string[]).includes(name)
					? readFileSync(skillDir(name), "utf8")
					: "No such skill.";
			}
			messages.push({ role: "tool", tool_call_id: tc.id, content: result });
		}
		if (bodyOf(calls) !== "none") break;
	}
	return { got: bodyOf(calls), calls };
}

async function main() {
	if (process.argv.includes("--list")) {
		for (const c of CASES)
			console.log(`${c.id.padEnd(22)} ${c.expect.padEnd(10)} ${c.prompt.replace(/\n/g, " ")}`);
		console.log(`\n${CASES.length} requests`);
		return;
	}
	const env = { ...envFile(), ...process.env } as Record<string, string | undefined>;
	const base = env.OPENAI_BASE_URL;
	const key = env.OPENAI_API_KEY;
	const model = env.MODEL;
	if (!base || !key || !model) {
		console.error(
			"Set OPENAI_BASE_URL, OPENAI_API_KEY and MODEL (a real model; use an ephemeral key), or run with --list."
		);
		process.exit(2);
	}
	const only = (env.CASE ?? "").split(",").filter(Boolean);
	const repeat = Math.max(1, Number(env.REPEAT ?? "1") || 1);
	const chosen = CASES.filter((c) => only.length === 0 || only.includes(c.id));
	const transcript: unknown[] = [];
	const results: Array<{ id: string; got: Body | "none" }> = [];
	for (const c of chosen) {
		for (let r = 0; r < repeat; r++) {
			try {
				const out = await runCase(base, key, model, c.prompt);
				results.push({ id: c.id, got: out.got });
				transcript.push({
					id: c.id,
					run: r + 1,
					got: out.got,
					calls: out.calls.map((x) => ({
						name: x.name,
						args: { ...x.args, content: undefined, spec: undefined },
					})),
				});
				console.log(
					`${out.got === c.expect ? "ok  " : "MISS"} ${c.id.padEnd(22)} expected ${c.expect.padEnd(10)} got ${out.got}`
				);
			} catch (err) {
				console.log(`ERR  ${c.id}: ${err instanceof Error ? err.message : err}`);
			}
		}
	}
	const t = tally(results);
	console.log(
		`\nmodel ${model}: ${t.hits}/${t.total} (${t.total ? Math.round((100 * t.hits) / t.total) : 0}%)`
	);
	for (const m of t.misses) console.log(`  miss ${m.id}: expected ${m.expect}, got ${m.got}`);
	mkdirSync("eval-output", { recursive: true });
	writeFileSync(
		`eval-output/routing-${model.replace(/[^\w.-]+/g, "_")}.json`,
		JSON.stringify({ model, ...t, transcript }, null, 2)
	);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
