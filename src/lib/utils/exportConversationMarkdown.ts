import type { Message } from "#lib/types/Message.ts";
import { MessageCodeExecutionUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { extractThink, stripThink } from "#lib/utils/stripThink.ts";
import {
	artifactEditKey,
	collectArtifacts,
	isHtmlDeck,
	splitArtifactSegments,
} from "#lib/utils/artifacts.ts";
import { userEditPlacements } from "#lib/utils/userEditCards.ts";
import { isMessageToolCallUpdate } from "#lib/utils/messageUpdates.ts";
import {
	buildToolTimeline,
	type ExportFileRef,
	type ExportToolStep,
	type ExportToolTimeline,
	type ExportTurnEvent,
} from "#lib/utils/exportToolTimeline.ts";

/**
 * Per-conversation Markdown export.
 *
 * Client-side only: the caller passes the already-loaded, already-visible
 * message branch (the same `messagesPath` the chat renders), so the export
 * trivially matches what the user saw — visible branch only, stopped-run
 * content already clamped by the server, no hidden branches, no replay of
 * `updates`. Nothing is sent anywhere and nothing is stored; the caller
 * triggers a blob-URL download via {@link downloadMarkdown}.
 *
 * Format decisions (all deliberate, all covered by the spec):
 * - One `# <title>` heading, then `## User` / `## Assistant (<model>)`
 *   turns in branch order. `score` votes are excluded (ephemeral UI state),
 *   as are elicitation/plan updates (live interactive state, not transcript).
 * - Reasoning renders FIRST in each assistant turn inside a collapsed
 *   `<details>` section rather than a `> ` blockquote: reasoning routinely
 *   contains fenced code blocks, which break when every line is quote-
 *   prefixed, while `<details>` keeps the markdown verbatim and renders
 *   collapsed on GitHub and elsewhere — mirroring the UI's collapsed
 *   "Thinking" block.
 * - Both reasoning sources are included — the `reasoning` field AND inline
 *   think blocks — deduplicated: when the UI folded one into the other
 *   the export keeps a single copy.
 * - `<artifact>` tag chrome is dropped and create/rewrite bodies are kept as
 *   fenced code with their language; update operations become a one-line
 *   summary (the diff pairs reference content the reader cannot see without
 *   the panel). Unclosed artifact tags from a stopped run export as fenced
 *   code too — partial bytes are still what the user saw.
 * - Direct-emission file blocks (titled fences, ```markdown title=x.md) are
 *   ordinary message content and pass through verbatim: language and title=
 *   annotation survive, so the file identity survives the export.
 * - Tool calls are summarized to their names with multiplicity
 *   (`_Used 5 tools: `ask_user_question` ×5._`) unless `includeToolCalls` is set. Then each
 *   call is a collapsed `<details>` block, in call order, after the thinking and before the
 *   answer: arguments as JSON, the approval outcome, the result in full, sub-agent and browse
 *   steps, code runs, background tasks and agent sessions (see `exportToolTimeline.ts`).
 *   Images and files are named references, never inline bytes.
 * - The user's own hand edits of a document or a table are a short user note where they
 *   happened (`_Edited "<title>" by hand (v2)._`), as in the chat: the new text is not repeated,
 *   it is the document's current version.
 * - Attachments and generated files are listed by name; bytes are out of
 *   scope for a text export.
 */

export interface ExportConversationInput {
	title: string;
	conversationId: string;
	/** Messages of the visible branch, in display order. */
	messages: Message[];
	/** Model display name for `## Assistant (…)` headings. */
	model?: string;
	/** Every tool call with its arguments and result, not just the names. */
	includeToolCalls?: boolean;
}

const LANGUAGE_FOR_ARTIFACT_KIND: Record<string, string> = {
	html: "html",
	svg: "svg",
	code: "",
	markdown: "markdown",
	react: "jsx",
	mermaid: "mermaid",
	table: "csv",
	slides: "markdown",
};

/** `My Chat Title!` → `my-chat-title`; empty titles fall back to `conversation`. */
export function slugifyTitle(title: string): string {
	const slug = title
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60)
		.replace(/-+$/g, "");
	return slug || "conversation";
}

/** `<slug>-<shortid>.md` (or `.json`), where the short id is the trailing 6 of the conversation id. */
export function exportFilename(
	title: string,
	conversationId: string,
	extension: "md" | "json" = "md"
): string {
	const short =
		String(conversationId)
			.replace(/[^a-zA-Z0-9]/g, "")
			.slice(-6) || "export";
	return `${slugifyTitle(title)}-${short}.${extension}`;
}

function normalizeWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Merge the two reasoning sources, dropping exact duplicates. The UI folds
 * the `reasoning` field and think blocks together, so when one already
 * contains the other only a single copy is kept.
 */
export function collectReasoning(message: Message): string[] {
	const parts: string[] = [];
	const seen: string[] = [];
	const push = (text: string) => {
		const trimmed = text.trim();
		if (!trimmed) return;
		const norm = normalizeWhitespace(trimmed);
		if (seen.some((s) => s.includes(norm) || norm.includes(s))) return;
		seen.push(norm);
		parts.push(trimmed);
	};
	if (message.reasoning) push(message.reasoning);
	for (const block of extractThink(message.content)) push(block);
	return parts;
}

/** Every tool call's name in call order, duplicates kept: five `ask_user_question` calls are five calls, not one. */
export function collectToolNames(message: Message): string[] {
	const names: string[] = [];
	for (const update of message.updates ?? []) {
		if (isMessageToolCallUpdate(update)) {
			names.push(update.call.name);
		}
	}
	return names;
}

/**
 * Group call names with multiplicity, keeping first-call order:
 * `["search", "search", "fetch"]` → `` ["`search` ×2", "`fetch`"] ``.
 */
export function formatToolNamesWithCounts(names: string[]): string[] {
	const counts = new Map<string, number>();
	for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
	return [...counts].map(([name, count]) =>
		count === 1 ? `\`${name}\`` : `\`${name}\` ×${count}`
	);
}

/** Names of files the run generated (`file` updates carry name + hash, not bytes). */
export function collectGeneratedFiles(message: Message): string[] {
	const files: string[] = [];
	for (const update of message.updates ?? []) {
		if (update.type === MessageUpdateType.File && !files.includes(update.name)) {
			files.push(update.name);
		}
	}
	return files;
}

/**
 * Names of persisted `execute_code` deliverables — the same refs the file
 * artifacts are derived from, so the export lists every versioned file even
 * though the bytes are out of scope for a text export.
 */
export function collectExecutedFiles(message: Message): string[] {
	const files: string[] = [];
	for (const update of message.updates ?? []) {
		if (
			update.type !== MessageUpdateType.CodeExecution ||
			(update.subtype !== MessageCodeExecutionUpdateType.Resolved &&
				update.subtype !== MessageCodeExecutionUpdateType.Outputs)
		) {
			continue;
		}
		for (const file of update.files ?? []) {
			if (file?.name && !files.includes(file.name)) files.push(file.name);
		}
	}
	return files;
}

/**
 * Render the answer body: think blocks removed (they live in the
 * reasoning section), `<artifact>` operations converted per the module
 * policy. All other text is verbatim.
 */
export function renderAnswerBody(content: string): string {
	const withoutThink = stripThink(content);
	if (!withoutThink.includes("<artifact")) return withoutThink;
	const rendered: string[] = [];
	for (const segment of splitArtifactSegments(withoutThink)) {
		if (segment.type === "text") {
			rendered.push(segment.content);
			continue;
		}
		const op = segment.op;
		if (op.kind === "create") {
			const fence =
				op.language?.trim() ||
				(op.type === "slides" && isHtmlDeck(op.content)
					? "html"
					: LANGUAGE_FOR_ARTIFACT_KIND[op.type]) ||
				"";
			rendered.push(
				`**Artifact: ${op.title} (\`${op.identifier}\`)**\n\n\`\`\`${fence}\n${op.content}\n\`\`\``
			);
		} else {
			const count = op.pairs.length;
			rendered.push(
				`_Edited artifact \`${op.identifier}\` (${count} change${count === 1 ? "" : "s"})._`
			);
		}
	}
	return rendered
		.join("")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function renderUserMessage(message: Message): string {
	const sections: string[] = [message.content.trim()];
	const attachments = (message.files ?? []).map((f) => f.name).filter(Boolean);
	if (attachments.length > 0) {
		sections.push(attachments.map((name) => `- Attachment: ${name}`).join("\n"));
	}
	return `## User\n\n${sections.filter((s) => s.length > 0).join("\n\n")}`;
}

/** A fence one backtick longer than any run inside the text, so the content can never close it. */
function fence(text: string, lang = ""): string {
	const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
	const ticks = "`".repeat(longest + 1);
	return `${ticks}${lang}\n${text}\n${ticks}`;
}

function formatBytes(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function fileLine(ref: ExportFileRef): string {
	const label = ref.kind === "image" ? "Image" : ref.kind === "audio" ? "Audio" : "File";
	const parts = [ref.name, ref.mimeType, ref.size != null ? formatBytes(ref.size) : undefined];
	return `- ${label}: ${parts.filter(Boolean).join(", ") || "unnamed"}`;
}

function inlineCode(text: string): string {
	return `\`${text.replace(/`/g, "'").replace(/\s+/g, " ").trim()}\``;
}

function renderToolStep(step: ExportToolStep, nested = false): string {
	const state = step.result
		? step.result.status === "error"
			? "error"
			: "done"
		: step.subAgent || step.browse
			? "no result"
			: "no result";
	const lines: string[] = [];
	lines.push(
		`<details>\n<summary>${nested ? "Call made by the code" : "Tool"}: ${inlineCode(step.name)} (${state})</summary>`
	);
	const args = step.arguments;
	const hasArgs = args && typeof args === "object" ? Object.keys(args).length > 0 : Boolean(args);
	if (hasArgs) {
		lines.push(
			`**Arguments**\n\n${fence(typeof args === "string" ? args : JSON.stringify(args, null, 2), typeof args === "string" ? "" : "json")}`
		);
	}
	if (step.approval) {
		const note = step.approval.note ? ` (${step.approval.note})` : "";
		lines.push(`**Approval:** ${step.approval.outcome}${note}`);
	}
	if (step.subAgent) {
		const sa = step.subAgent;
		const head = `**Sub-agent${sa.preset ? ` (${sa.preset})` : ""}:** ${sa.title}, ${sa.model}, ${sa.status}`;
		const list = sa.steps.map(
			(s) => `${s.outcome === "ok" ? "-" : `- [${s.outcome}]`} ${s.tool}: ${s.label}`
		);
		lines.push([head, ...list].join("\n"));
	}
	if (step.browse) {
		const b = step.browse;
		const head = `**Browser task:** ${b.goal} (${b.model}, ${b.status})`;
		const list = b.steps.map(
			(s, i) =>
				`${i + 1}. ${s.action}${s.page ? ` on "${s.page}"` : ""} [${s.state}]${s.note ? `: ${s.note}` : ""}`
		);
		const tail = [
			b.finalUrl ? `Ended on ${b.finalUrl}` : "",
			b.stoppedReason ? `Stopped: ${b.stoppedReason}` : "",
		].filter(Boolean);
		lines.push([head, ...list, ...tail].join("\n"));
	}
	if (step.codeRun) {
		const c = step.codeRun;
		const parts = [`**Code run:** ${c.ok ? "ok" : "failed"}`];
		if (c.stdout) parts.push(`stdout\n\n${fence(c.stdout)}`);
		if (c.stderr) parts.push(`stderr\n\n${fence(c.stderr)}`);
		if (c.result) parts.push(`result\n\n${fence(c.result)}`);
		if (c.error) parts.push(`error\n\n${fence(c.error)}`);
		if (c.files.length > 0) parts.push(c.files.map(fileLine).join("\n"));
		lines.push(parts.join("\n\n"));
	}
	if (step.toolCalls && step.toolCalls.length > 0) {
		const n = step.toolCalls.length;
		lines.push(
			[
				`**Calls made by the code** (${n} call${n === 1 ? "" : "s"}, in order)`,
				...step.toolCalls.map((c) => renderToolStep(c, true)),
			].join("\n\n")
		);
	}
	if (step.result) {
		const r = step.result;
		const parts = [r.status === "error" ? "**Error**" : "**Result**"];
		if (r.text) parts.push(fence(r.text));
		if (r.data !== undefined) parts.push(fence(JSON.stringify(r.data, null, 2), "json"));
		if (r.files.length > 0) parts.push(r.files.map(fileLine).join("\n"));
		if (r.hasApp) parts.push("_Showed an interactive page in the chat._");
		if (!r.text && r.data === undefined && r.files.length === 0 && r.status === "success") {
			parts.push("_No output._");
		}
		lines.push(parts.join("\n\n"));
	}
	return `${lines.join("\n\n")}\n\n</details>`;
}

function renderTurnEvent(event: ExportTurnEvent): string {
	if (event.kind === "backgroundTask" && event.command) {
		const body = [
			`**Background command** ${inlineCode(event.command)}: ${event.state}`,
			event.text ? fence(event.text) : "",
		].filter(Boolean);
		return `<details>\n<summary>Background command (${event.state})</summary>\n\n${body.join("\n\n")}\n\n</details>`;
	}
	if (event.kind === "backgroundTask") {
		const body = [
			`**Background task** ${inlineCode(event.taskId)}: ${event.state}${event.followUp ? " (follow-up)" : ""}`,
			event.summary,
			event.text ? fence(event.text) : "",
		].filter(Boolean);
		return `<details>\n<summary>Background task (${event.state})</summary>\n\n${body.join("\n\n")}\n\n</details>`;
	}
	const where = [event.machine, event.workspace].filter(Boolean).join(" / ");
	return `_Agent session ${event.action}: ${event.title}${where ? ` (${where})` : ""} — ${inlineCode(event.sessionId)}._`;
}

function renderToolTimeline(timeline: ExportToolTimeline): string[] {
	return [
		...timeline.steps.map((step) => renderToolStep(step)),
		...timeline.events.map(renderTurnEvent),
	];
}

function renderAssistantMessage(
	message: Message,
	model?: string,
	includeToolCalls = false
): string {
	const heading = model ? `## Assistant (${model})` : "## Assistant";
	const sections: string[] = [];
	const reasoning = collectReasoning(message);
	if (reasoning.length > 0) {
		sections.push(
			`<details>\n<summary>Thinking</summary>\n\n${reasoning.join("\n\n")}\n\n</details>`
		);
	}
	const toolNames = collectToolNames(message);
	if (includeToolCalls) {
		sections.push(...renderToolTimeline(buildToolTimeline(message)));
	} else if (toolNames.length > 0) {
		sections.push(
			`_Used ${toolNames.length} tool${toolNames.length === 1 ? "" : "s"}: ${formatToolNamesWithCounts(toolNames).join(", ")}._`
		);
	}
	const answer = renderAnswerBody(message.content);
	if (answer) sections.push(answer);
	const legacy = collectGeneratedFiles(message);
	const generated = [
		...legacy,
		...collectExecutedFiles(message).filter((name) => !legacy.includes(name)),
	];
	if (generated.length > 0) {
		sections.push(generated.map((name) => `- Generated file: ${name}`).join("\n"));
	}
	const attachments = (message.files ?? []).map((f) => f.name).filter(Boolean);
	if (attachments.length > 0) {
		sections.push(attachments.map((name) => `- Attachment: ${name}`).join("\n"));
	}
	if (message.interrupted) sections.push("_Generation stopped._");
	return `${heading}\n\n${sections.filter((s) => s.length > 0).join("\n\n")}`;
}

/** Serialize the visible branch to Markdown, one section per turn in order. */
export function exportConversationToMarkdown(input: ExportConversationInput): string {
	const title = input.title.trim() || "Untitled conversation";
	const visible = input.messages.filter(
		(message) => message.from === "user" || message.from === "assistant"
	);
	const edits = userEditPlacements(visible);
	const registry = edits.size > 0 ? collectArtifacts(visible) : undefined;
	const turns = visible.flatMap((message) => {
		const rendered =
			message.from === "user"
				? renderUserMessage(message)
				: renderAssistantMessage(message, input.model, input.includeToolCalls);
		const notes = (edits.get(message.id) ?? []).flatMap(({ messageId, edit }) => {
			const key = artifactEditKey(messageId, edit.id);
			const version = registry?.artifacts
				.get(edit.identifier)
				?.versions.find((v) => v.opKey === key);
			if (!version) return [];
			const docTitle = version.title.replace(/["\n\r]/g, " ").trim();
			return [`## User\n\n_Edited "${docTitle}" by hand (v${version.version})._`];
		});
		return [rendered, ...notes];
	});
	return `# ${title}\n\n${turns.join("\n\n---\n\n")}\n`;
}

/**
 * Download a Markdown export via a blob-URL anchor — the same mechanism as
 * the artifact panel's file download. Client-side only.
 */
export function downloadMarkdown(filename: string, markdown: string): void {
	downloadText(filename, markdown, "text/markdown;charset=utf-8");
}

/** Same download for any text format (the JSON export). */
export function downloadText(filename: string, text: string, mime: string): void {
	const blob = new Blob([text], { type: mime });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	a.remove();
	URL.revokeObjectURL(url);
}
