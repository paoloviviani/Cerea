import type { Message } from "#lib/types/Message.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";

/**
 * What a conversation export says about the tool calls of one assistant turn.
 *
 * Built only from the `updates` the chat itself renders, so the export shows exactly what the
 * chat view shows: the same arguments, the same results, the same approval cards. Bytes never
 * travel: an image or a file is a named reference (type and size), never base64.
 */

/** A file or image a tool returned, as a reference. */
export interface ExportFileRef {
	kind: "image" | "audio" | "file";
	name?: string;
	mimeType?: string;
	/** Bytes, when known or derivable from an inline payload. */
	size?: number;
}

export interface ExportToolResult {
	status: "success" | "error";
	/** The text the tool returned (or the error message), in full. */
	text: string;
	/** Anything else the result carried, with inline payloads replaced by references. */
	data?: unknown;
	files: ExportFileRef[];
	/** The result links a page the chat shows inline (an MCP App): noted, never inlined. */
	hasApp?: boolean;
}

export interface ExportApproval {
	/** What the user chose, in words. */
	outcome:
		| "approved"
		| "approved for this chat"
		| "approved for this site"
		| "approved for this task"
		| "always allowed"
		| "declined"
		| "cancelled"
		| "expired"
		| "stopped"
		| "withdrawn"
		| "no answer";
	/** Why a reviewer settled it, when one did ("Auto-allowed by reviewer model"). */
	note?: string;
}

export interface ExportSubAgent {
	title: string;
	model: string;
	preset?: string;
	status: string;
	steps: Array<{ tool: string; label: string; outcome: string }>;
}

export interface ExportBrowse {
	goal: string;
	model: string;
	status: string;
	steps: Array<{ action: string; page?: string; state: string; note?: string }>;
	finalUrl?: string;
	stoppedReason?: string;
}

export interface ExportCodeRun {
	ok: boolean;
	stdout: string;
	stderr: string;
	result?: string;
	error?: string;
	files: ExportFileRef[];
}

export interface ExportToolStep {
	id: string;
	name: string;
	arguments: unknown;
	approval?: ExportApproval;
	result?: ExportToolResult;
	subAgent?: ExportSubAgent;
	browse?: ExportBrowse;
	codeRun?: ExportCodeRun;
	/**
	 * Calls a code run made through its `tools` module (ADR 0141), in call order, each with its own
	 * result. Only on the `execute_code` step that made them; never listed as top-level steps.
	 */
	toolCalls?: ExportToolStep[];
}

/** A thing the turn started that lives past the call: a background task or a coding-agent session. */
export type ExportTurnEvent =
	| {
			kind: "backgroundTask";
			taskId: string;
			command?: string;
			state: string;
			summary?: string;
			text?: string;
			followUp?: boolean;
	  }
	| {
			kind: "agentSession";
			action: string;
			title: string;
			machine?: string;
			workspace?: string;
			sessionId: string;
	  };

export interface ExportToolTimeline {
	steps: ExportToolStep[];
	events: ExportTurnEvent[];
}

const MAX_DEPTH = 8;

function approxBytes(base64: string): number {
	const clean = base64.replace(/\s+/g, "");
	const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}

const DATA_URI = /^data:([^;,]+)?(;[^,]*)?,/;

/** Strip `user:password@` from a URL, so a link in an export never carries credentials. */
export function stripUrlCredentials(url: string): string {
	return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, "$1");
}

/**
 * Replace inline binary payloads with references, keeping everything else as is. Collected
 * references go to `refs` so the caller can list them next to the text.
 */
export function sanitizeValue(value: unknown, refs: ExportFileRef[], depth = 0): unknown {
	if (typeof value === "string") {
		const uri = DATA_URI.exec(value);
		if (uri) {
			const mime = uri[1] || undefined;
			const ref: ExportFileRef = {
				kind: mime?.startsWith("image/") ? "image" : "file",
				mimeType: mime,
				size: approxBytes(value.slice(uri[0].length)),
			};
			refs.push(ref);
			return `[${ref.kind}: ${mime ?? "unknown type"}, ${ref.size} bytes]`;
		}
		return value;
	}
	if (value === null || typeof value !== "object") return value;
	if (depth >= MAX_DEPTH) return "[nested too deeply]";
	if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, refs, depth + 1));
	const obj = value as Record<string, unknown>;
	const mime = typeof obj["mimeType"] === "string" ? obj["mimeType"] : undefined;
	const type = obj["type"];
	if (
		(type === "image" || type === "audio") &&
		(typeof obj["data"] === "string" || typeof obj["url"] === "string")
	) {
		const ref: ExportFileRef = {
			kind: type,
			mimeType: mime,
			size:
				typeof obj["size"] === "number"
					? obj["size"]
					: typeof obj["data"] === "string"
						? approxBytes(obj["data"])
						: undefined,
		};
		if (typeof obj["name"] === "string") ref.name = obj["name"];
		refs.push(ref);
		return { type, ...(mime ? { mimeType: mime } : {}), ...(ref.size ? { size: ref.size } : {}) };
	}
	const out: Record<string, unknown> = {};
	for (const [key, inner] of Object.entries(obj)) {
		if ((key === "blob" || key === "data") && typeof inner === "string" && mime) {
			const ref: ExportFileRef = { kind: "file", mimeType: mime, size: approxBytes(inner) };
			refs.push(ref);
			out[key] = `[file: ${mime}, ${ref.size} bytes]`;
			continue;
		}
		out[key] = sanitizeValue(inner, refs, depth + 1);
	}
	return out;
}

/** Arguments are stored with objects as JSON text; show the structure, as the chat does. */
function expandJsonText(value: unknown): unknown {
	if (typeof value !== "string" || !/^\s*[{[]/.test(value)) return value;
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed !== null && typeof parsed === "object" ? parsed : value;
	} catch {
		return value;
	}
}

function expandArguments(parameters: unknown, refs: ExportFileRef[]): unknown {
	if (!parameters || typeof parameters !== "object") return parameters;
	return sanitizeValue(
		Object.fromEntries(
			Object.entries(parameters as Record<string, unknown>).map(([k, v]) => [k, expandJsonText(v)])
		),
		refs
	);
}

function isEmpty(value: unknown): boolean {
	return !value || (typeof value === "object" && Object.keys(value as object).length === 0);
}

function describeOutputs(outputs: Record<string, unknown>[]): {
	text: string;
	data?: unknown;
	files: ExportFileRef[];
} {
	const files: ExportFileRef[] = [];
	const texts: string[] = [];
	const rest: Record<string, unknown>[] = [];
	for (const output of outputs) {
		const own: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(output)) {
			if (value == null) continue;
			if (key === "text" && typeof value === "string") {
				texts.push(value);
			} else if (key === "content" && Array.isArray(value)) {
				const leftover: unknown[] = [];
				for (const block of value) {
					const b = block as Record<string, unknown> | null;
					if (b && b["type"] === "text" && typeof b["text"] === "string") {
						texts.push(b["text"]);
					} else {
						leftover.push(sanitizeValue(block, files));
					}
				}
				if (leftover.length > 0) own[key] = leftover;
			} else if (key === "imagesNotShown" && typeof value === "number") {
				own[key] = value;
			} else {
				own[key] = sanitizeValue(value, files);
			}
		}
		if (Object.keys(own).length > 0) rest.push(own);
	}
	return {
		text: texts.join("\n"),
		...(rest.length > 0 ? { data: rest.length === 1 ? rest[0] : rest } : {}),
		files,
	};
}

function codeFiles(files: Array<{ name: string; size: number }> | undefined): ExportFileRef[] {
	return (files ?? []).map((f) => ({ kind: "file", name: f.name, size: f.size }));
}

/** The tool calls, approvals, sub-agents, browse steps and long-lived starts of one assistant turn, in call order. */
export function buildToolTimeline(message: Message): ExportToolTimeline {
	const steps: ExportToolStep[] = [];
	const events: ExportTurnEvent[] = [];
	const byId = new Map<string, ExportToolStep>();
	const approvalAnchors = new Map<string, string>(); // elicitationId -> step id
	const executionStep = new Map<string, string>(); // executionId -> step id

	const stepFor = (id: string, fallbackName: string, parentUuid?: string): ExportToolStep => {
		let step = byId.get(id);
		if (!step) {
			step = { id, name: fallbackName, arguments: {} };
			byId.set(id, step);
			// A call made by a code run goes under its parent; an unknown parent keeps it top-level.
			const parent = parentUuid && parentUuid !== id ? byId.get(parentUuid) : undefined;
			if (parent) (parent.toolCalls ??= []).push(step);
			else steps.push(step);
		}
		return step;
	};

	const updates: MessageUpdate[] = message.updates ?? [];
	for (const update of updates) {
		switch (update.type) {
			case MessageUpdateType.Tool: {
				const step = stepFor(
					update.uuid,
					"tool",
					update.subtype === MessageToolUpdateType.Call ? update.parentUuid : undefined
				);
				if (update.subtype === MessageToolUpdateType.Call) {
					step.name = update.call.name;
					// A later Call with the real arguments replaces the empty pending one.
					const args = expandArguments(update.call.parameters, []);
					if (!isEmpty(args) || isEmpty(step.arguments)) step.arguments = args;
				} else if (update.subtype === MessageToolUpdateType.Result) {
					const result = update.result;
					if (isEmpty(step.arguments) && result.call?.parameters) {
						step.arguments = expandArguments(result.call.parameters, []);
					}
					if (result.status === ToolResultStatus.Success) {
						const described = describeOutputs(result.outputs ?? []);
						step.result = {
							status: "success",
							...described,
							...(result.app ? { hasApp: true } : {}),
						};
					} else {
						step.result = { status: "error", text: result.message, files: [] };
					}
				} else if (update.subtype === MessageToolUpdateType.Error) {
					step.result = { status: "error", text: update.message, files: [] };
				}
				break;
			}
			case MessageUpdateType.SubAgent: {
				const step = stepFor(update.uuid, update.preset === "research" ? "research" : "delegate");
				step.subAgent = {
					title: update.title,
					model: update.model,
					...(update.preset ? { preset: update.preset } : {}),
					status: update.status,
					steps: update.steps.map((s) => ({ tool: s.tool, label: s.label, outcome: s.outcome })),
				};
				break;
			}
			case MessageUpdateType.Browse: {
				const step = stepFor(update.uuid, "browse");
				step.browse = {
					goal: update.goal,
					model: update.model,
					status: update.status,
					steps: update.steps.map((s) => ({
						action: s.action,
						...(s.page ? { page: s.page } : {}),
						state: s.state,
						...(s.note ? { note: s.note } : {}),
					})),
					...(update.finalUrl ? { finalUrl: stripUrlCredentials(update.finalUrl) } : {}),
					...(update.stoppedReason ? { stoppedReason: update.stoppedReason } : {}),
				};
				break;
			}
			case MessageUpdateType.CodeExecution: {
				if (update.subtype === MessageCodeExecutionUpdateType.Request && update.toolUuid) {
					executionStep.set(update.executionId, update.toolUuid);
					const step = stepFor(update.toolUuid, "execute_code");
					if (isEmpty(step.arguments)) step.arguments = { code: update.code };
				} else if (update.subtype === MessageCodeExecutionUpdateType.Resolved) {
					const id = executionStep.get(update.executionId);
					if (!id) break;
					const step = stepFor(id, "execute_code");
					const o = update.outcome;
					step.codeRun = {
						ok: o.ok,
						stdout: o.stdout,
						stderr: o.stderr,
						...(o.result ? { result: o.result } : {}),
						...(o.error ? { error: o.error } : {}),
						files: codeFiles(update.files),
					};
				}
				break;
			}
			case MessageUpdateType.Elicitation: {
				if (update.subtype === "request") {
					const approval = update.request.toolApproval;
					if (!approval) break;
					const id = update.toolUuid ?? pickApprovalTarget(steps, approval.tool);
					const step = id
						? stepFor(id, approval.tool)
						: stepFor(`approval-${update.request.elicitationId}`, approval.tool);
					if (isEmpty(step.arguments)) step.arguments = expandArguments(approval.args, []);
					step.approval = { outcome: "no answer" };
					approvalAnchors.set(update.request.elicitationId, step.id);
				} else {
					const id = approvalAnchors.get(update.elicitationId);
					const step = id ? byId.get(id) : undefined;
					if (!step) break;
					step.approval = {
						outcome: approvalOutcome(update.action, update.resolution, update.content?.["scope"]),
						...(update.note ? { note: update.note } : {}),
					};
				}
				break;
			}
			case MessageUpdateType.BackgroundTask: {
				const existing = events.find(
					(e) => e.kind === "backgroundTask" && e.taskId === update.taskId
				);
				const next: ExportTurnEvent = {
					kind: "backgroundTask",
					taskId: update.taskId,
					...(update.command ? { command: update.command } : {}),
					state: update.state,
					...(update.summary ? { summary: update.summary } : {}),
					...(update.text ? { text: update.text } : {}),
					...(update.followUp ? { followUp: true } : {}),
				};
				if (existing) events[events.indexOf(existing)] = next;
				else events.push(next);
				break;
			}
			case MessageUpdateType.AgentSession: {
				events.push({
					kind: "agentSession",
					action: update.action,
					title: update.title,
					machine: update.labels?.device,
					workspace: update.labels?.workspace,
					sessionId: update.sessionId,
				});
				break;
			}
			default:
				break;
		}
	}
	return { steps, events };
}

/** The latest step of that tool still waiting for its answer. */
function pickApprovalTarget(steps: ExportToolStep[], tool: string): string | undefined {
	for (let i = steps.length - 1; i >= 0; i -= 1) {
		const s = steps[i];
		if (s.name === tool && !s.approval) return s.id;
	}
	return undefined;
}

function approvalOutcome(
	action: "accept" | "decline" | "cancel",
	resolution: "user" | "expired" | "aborted" | "withdrawn",
	scope: unknown
): ExportApproval["outcome"] {
	if (resolution === "expired") return "expired";
	if (resolution === "aborted") return "stopped";
	if (resolution === "withdrawn") return "withdrawn";
	if (action === "decline") return "declined";
	if (action === "cancel") return "cancelled";
	if (scope === "always") return "always allowed";
	if (scope === "conversation") return "approved for this chat";
	if (scope === "site") return "approved for this site";
	if (scope === "task") return "approved for this task";
	return "approved";
}
