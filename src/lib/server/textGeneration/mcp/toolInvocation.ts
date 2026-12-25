import type { ToolBlocker } from "./toolBlocker";
import { randomUUID } from "crypto";
import { logger } from "../../logger";
import type { MessageUpdate } from "#lib/types/MessageUpdate.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageToolUpdateType,
	MessageUpdateType,
} from "#lib/types/MessageUpdate.ts";
import { saveResultFiles } from "#lib/server/mcp/resultFiles.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { McpToolMapping } from "#lib/server/mcp/tools.ts";
import type { McpServerConfig } from "#lib/server/mcp/httpClient.ts";
import type { McpClientKind } from "#lib/server/mcp/client.ts";
import {
	callMcpTool,
	getMcpToolTimeoutMs,
	type McpToolTextResponse,
} from "#lib/server/mcp/httpClient.ts";
import { getClient } from "#lib/server/mcp/clientPool.ts";
import { appSnapshotFor } from "#lib/server/mcp/apps/snapshot.ts";
import type {
	BuiltinTool,
	BuiltinToolImage,
	NestedApprovalDecision,
	NestedApprovalTarget,
	NestedTools,
} from "../builtinTools/types";
import { NESTED_EXCLUDED_TOOLS } from "#lib/server/codeExecution/nestedPolicy.ts";
import type { BridgeCallOutcome } from "#lib/server/codeExecution/toolBridge.ts";
import type { OpenAiTool } from "#lib/server/mcp/tools.ts";
import {
	fitBatchToBudget,
	type ImageBudget,
	type ImageProcessor,
} from "#lib/server/endpoints/images.ts";
import { pictureMessages, type ToolPictures } from "./pictureMessages";
import { isExternalTool, markUntrustedResult } from "../untrusted";
import { openDurableElicitation, type ElicitationSink } from "#lib/server/mcp/elicitation.ts";
import { turnAwaitingInput } from "#lib/server/generation/turnState.ts";
import { attachFileRefsToArgs, type FileRefResolver } from "./fileRefs";
import { resolveFileReferences, withFileRefNotes } from "./fileReferences";
import type { ToolCallGuard } from "./toolGuard";
import type { Client } from "@modelcontextprotocol/client";
import type { ObjectId } from "mongodb";
import { openToolApprovalPrompt } from "../builtinTools/toolApproval";
import { GENERATE_IMAGE_TOOL_NAME } from "../builtinTools/generateImageTool";
import { runsWithoutAsking } from "#lib/server/mcp/readOnlyTool.ts";
import { parseImageArgs } from "#lib/server/imageGeneration.ts";
import { WEB_FETCH_TOOL_NAME, webFetchNeedsApproval } from "../builtinTools/webFetchTool";
import { WEB_FETCH_STRUCTURED_TOOL_NAME } from "../builtinTools/webFetchStructuredTool";
import { SCHEDULE_TOOL_NAME, parseScheduleToolArgs } from "../builtinTools/scheduleTool";
import { AGENT_ACTING_TOOLS } from "../builtinTools/agentSessionTools";
import type { QueuedApprovalCall } from "#lib/types/McpElicitation.ts";
import type { ToolReviewer } from "#lib/types/ChatToolReview.ts";
import { clampSchedulePermission, decide, type RunKind } from "#lib/server/approval/decide.ts";
import { settleReview } from "#lib/server/approval/settle.ts";
import type { FreshToken } from "../utils/freshAuth";
import {
	enterPlaywright,
	isPlaywrightConfig,
	judgePlaywrightCall,
	observePlaywrightResult,
	playwrightDepsFor,
	playwrightKey,
	playwrightStateFor,
} from "#lib/server/browser/playwrightGate.ts";
import { browserSettings } from "#lib/server/browser/settings.ts";
import type { BrowserLeaseScope } from "#lib/server/browser/playwrightLease.ts";
import {
	downloadNotes,
	parseDownloadEvents,
	savePlaywrightDownloads,
} from "#lib/server/browser/playwrightDownloads.ts";

export type Primitive = string | number | boolean;

export type ToolRun = {
	name: string;
	parameters: Record<string, Primitive>;
	output: string;
};

export interface NormalizedToolCall {
	id: string;
	name: string;
	arguments: string;
}

export interface ExecuteToolCallsParams {
	calls: NormalizedToolCall[];
	mapping: Record<string, McpToolMapping>;
	servers: McpServerConfig[];
	/** Returns `null` when the call's argument string could not be decoded — see `toolArgs.ts`. */
	parseArgs: (raw: unknown) => Record<string, unknown> | null;
	resolveFileRef?: FileRefResolver;
	toPrimitive: (value: unknown) => Primitive | undefined;
	processToolOutput: (text: string) => {
		annotated: string;
		sources: { index: number; link: string }[];
	};
	abortSignal?: AbortSignal;
	/** What to tell the model about a call to a name with no tool behind it, by name. */
	unknownToolNotes?: Record<string, string>;
	toolTimeoutMs?: number;
	/** Reasoning that led to this round of calls; persisted on the round's first Call update. */
	roundReasoning?: string;
	/** Visible text streamed before this round's calls; persisted on the round's first Call update. */
	roundContent?: string;
	/** Omit and elicitation requests raised by these calls are declined. */
	elicitation?: { conversationId: ObjectId; generationId?: string; messageId?: string };
	/** Identity the turn runs as, for a builtin that has to be resumable later. */
	owner?: { userId?: ObjectId; sessionId?: string };
	/**
	 * One browser per computer (ADR 0144): the run's hold on the computers whose Playwright browser it
	 * uses, taken at the first call and given back by the caller when the run ends. Absent: no lease.
	 */
	browserLeases?: BrowserLeaseScope;
	/** The user's gateway token, for a downloaded document the privacy pipelines read. */
	gatewayToken?: string;
	/** A current token for the builtins and the reviewer, when this run can outlast the turn's. */
	freshToken?: FreshToken;
	/** Locally-executed tools, dispatched before the MCP mapping lookup. */
	builtinTools?: BuiltinTool[];
	/** Policy gate consulted around every MCP dispatch (not builtins) — see toolGuard.ts. */
	guard?: ToolCallGuard;
	/** Identity these calls introduce themselves to the server with. */
	clientKind?: McpClientKind;
	/**
	 * The global tool-approval gate (ADR 0075), covering `web_fetch` and every
	 * MCP tool. Absent behaves like today: nothing is gated — only the real
	 * caller (`runMcpFlow.ts`) wires this, so every other caller (tests
	 * included) keeps dispatching straight through unless it opts in.
	 */
	toolApproval?: {
		policy: "always-allow" | "manual";
		approvedTools: ReadonlySet<string>;
		/**
		 * The same set `web_fetch`'s own execute() reads and grows — passing the
		 * identical reference means a URL fetched (or approved) once during this
		 * round is trusted for the rest of it, exactly as it already was.
		 */
		webFetchAllowedUrls: Set<string>;
		/** The set `web_fetch` reads and grows too: pictures listed by pages this conversation read. */
		webFetchListedPictures?: ReadonlySet<string>;
		/**
		 * A run nobody is watching (a scheduled chat): a call that would open an approval card is
		 * refused instead, in the words a sub-agent's refusal uses, and the turn never parks. (What
		 * counts as needing approval is the policy and grants passed in: a scheduled run in `ask`
		 * mode is given manual and none, see `approvalStateFor`.)
		 */
		unattended?: boolean;
		/**
		 * The person did not send this turn (a resumed scheduled or woken turn): `schedule` opens the
		 * approval card whatever the policy, so that such a turn makes nothing on its own.
		 */
		startedByNobody?: boolean;
		/**
		 * The administrator's "Ask before generating images" switch: `generate_image` opens the
		 * approval card whatever the person's own policy is (a grant "for the conversation" still
		 * covers it). Off or absent, image generation runs without asking.
		 */
		askBeforeImages?: boolean;
		/**
		 * Auto (ADR 0147): the policy is `manual` and a reviewer stands in front of the card. A call
		 * that would open one is first put to the reviewer, which lets it run or leaves it to the
		 * card (or, unattended, to the refusal). Cards that always confirm skip it.
		 */
		reviewer?: ToolReviewer;
	};
	/**
	 * The turn's blocker. Told about every failure that came from the tool
	 * itself — an error result, a transport failure, a builtin that threw —
	 * and consulted once per round before anything else happens to a call: a
	 * blocked call is refused with the blocker's message, with no approval
	 * prompt and no dispatch. Refusals this function makes on its own (an
	 * unapproved call, undecodable arguments, a second parking call) say
	 * nothing about the tool and are not reported.
	 */
	toolBlocker?: ToolBlocker;
	/**
	 * The model's image limits (type, size in bytes, pixels), as the turn's own image processor applies them
	 * to what the user attaches. Pictures a builtin returns are fitted through it; absent sends them as they are.
	 */
	imageProcessor?: ImageProcessor;
	/**
	 * What one round's pictures may add up to together, in bytes, after the attachments of the request
	 * (see `fitBatchToBudget`). Absent: no total.
	 */
	imageBudget?: ImageBudget;
	/**
	 * The tool definitions the model was sent (the turn's set, by reference: a connector loaded mid-turn
	 * appears in it). Code mode lists these to a code run. Absent: a builtin gets no `nestedTools`.
	 */
	toolDefinitions?: OpenAiTool[];
	/**
	 * Set when this call is one a code run makes through its `tools` module (ADR 0141): the Call update
	 * names the run's `execute_code` call, a call that needs approval waits for `ask` instead of parking
	 * the turn, and the summary carries the call's own result for the run, not for the model.
	 */
	nested?: {
		parentUuid: string;
		ask: (target: NestedApprovalTarget) => Promise<NestedApprovalDecision>;
	};
}

/**
 * All of a round's pictures (every call's, in call order) through the turn's image processor, held to
 * one budget together (see `fitBatchToBudget`). A picture the processor cannot fit is dropped with a note
 * in its place, alone.
 */
async function fitPictures(
	groups: ToolPictures[],
	processor: ImageProcessor | undefined,
	budget: ImageBudget | undefined
): Promise<ToolPictures[]> {
	if (!processor) return groups;
	const entries = groups.flatMap((group, g) =>
		group.images.map((image, i) => ({
			g,
			i,
			file: {
				type: "base64" as const,
				name: image.label,
				value: image.base64,
				mime: image.mime,
			},
		}))
	);
	// Each picture on its own first, so one that cannot be fitted is left out of the batch.
	const usable: typeof entries = [];
	for (const entry of entries) {
		try {
			await processor(entry.file);
			usable.push(entry);
		} catch (err) {
			logger.warn({ err }, "[builtin] a picture could not be fitted to the model's image limits");
		}
	}
	const fitted = new Map<(typeof entries)[number], { image: Buffer; mime: string }>();
	if (usable.length > 0) {
		const files = usable.map((entry) => entry.file);
		const results = budget
			? await fitBatchToBudget(files, processor, budget)
			: await Promise.all(files.map((file) => processor(file)));
		usable.forEach((entry, k) => fitted.set(entry, results[k]));
	}
	return groups.map((group, g) => ({
		...group,
		images: group.images.map((image, i) => {
			const entry = entries.find((e) => e.g === g && e.i === i);
			const r = entry && fitted.get(entry);
			return r
				? { ...image, mime: r.mime, base64: r.image.toString("base64") }
				: { ...image, mime: "", base64: "" };
		}),
	}));
}

/** Where a gated call dispatches: an MCP server, or the `web_fetch` builtin. */
type ApprovalTarget = {
	/** Grant key: server-qualified (`"server:tool"`) for MCP, else `"web_fetch"`. */
	qualifiedName: string;
	mcp?: { server: string; toolName: string };
	/** Asks whatever the policy says, and a standing grant never covers it. */
	alwaysConfirm?: boolean;
	/** Follows the policy and reviewer, but a grant for the conversation never covers it (`schedule`). */
	noStandingGrant?: true;
	/**
	 * The arguments the card shows, the resume re-issues and a call that runs without a card is made
	 * with, when they differ from the call's (a clamped schedule mode).
	 */
	args?: Record<string, unknown>;
};

export interface ToolCallExecutionResult {
	toolMessages: ChatCompletionMessageParam[];
	toolRuns: ToolRun[];
	finalAnswer?: { text: string; interrupted: boolean };
	/** A 2026-era prompt is open; this round has no result until it is answered. */
	awaitingInput?: boolean;
	/** A nested call's own outcome (see `ExecuteToolCallsParams.nested`): what the run gets back. */
	nestedOutcome?: BridgeCallOutcome;
}

export type ToolExecutionEvent =
	| { type: "update"; update: MessageUpdate }
	| { type: "complete"; summary: ToolCallExecutionResult };

/**
 * Whether a string is valid, parseable JSON encoding an object. Guards
 * argumentsRaw persistence: a model can stream a truncated or otherwise
 * malformed `arguments` string, which `parseArgs` already tolerates for the
 * live tool call (falling back to `{}`), but persisting that malformed
 * string as argumentsRaw would later replay invalid JSON as a historical
 * tool_calls.function.arguments — some providers validate that field and
 * would reject the whole continuation, not just this one call.
 */
export function isValidJsonObject(raw: string): boolean {
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
	} catch {
		return false;
	}
}

const serverMap = (servers: McpServerConfig[]): Map<string, McpServerConfig> => {
	const map = new Map<string, McpServerConfig>();
	for (const server of servers) {
		if (!server?.name) continue;
		// `resolveConnectors` never offers two connectors with one name (C169); if one gets
		// here anyway, the first stays and the tool is never sent to the other.
		if (map.has(server.name)) {
			logger.warn({ server: server.name }, "[mcp] two servers share a name: the first is used");
			continue;
		}
		map.set(server.name, server);
	}
	return map;
};

/** How a nested call's failure reads to the code that made it: what the chat refused, or what failed. */
function nestedFailureKind(message: string): "refused" | "declined" | "failed" {
	if (/declined|did not answer in time/i.test(message)) return "declined";
	if (
		/is blocked|not allowed|nobody to ask|unknown (mcp )?(function|server)|REFUSED/i.test(message)
	) {
		return "refused";
	}
	return "failed";
}

export async function* executeToolCalls({
	calls,
	mapping,
	servers,
	parseArgs,
	resolveFileRef,
	toPrimitive,
	processToolOutput,
	abortSignal,
	unknownToolNotes,
	toolTimeoutMs,
	roundReasoning,
	roundContent,
	elicitation,
	owner,
	browserLeases,
	gatewayToken,
	freshToken,
	builtinTools,
	guard,
	clientKind,
	toolApproval,
	toolBlocker,
	imageProcessor,
	imageBudget,
	toolDefinitions,
	nested,
}: ExecuteToolCallsParams): AsyncGenerator<ToolExecutionEvent, void, undefined> {
	const effectiveTimeoutMs = toolTimeoutMs ?? getMcpToolTimeoutMs();
	const toolMessages: ChatCompletionMessageParam[] = [];
	const toolRuns: ToolRun[] = [];
	const serverLookup = serverMap(servers);
	/** Whether a tool's server (by the name the chat knows it by) is the managed Playwright one. */
	const isPlaywrightName = (name: string): boolean => {
		const cfg = serverLookup.get(name);
		return cfg ? isPlaywrightConfig(cfg) : false;
	};
	// Pre-emit call + ETA updates and prepare tasks
	type TaskResult = {
		index: number;
		output?: string;
		structured?: unknown;
		blocks?: unknown[];
		error?: string;
		/** Pictures a builtin returned (look_doc): sent to the model as a user message after the round's tool messages. */
		images?: BuiltinToolImage[];
		imagesOf?: string;
		awaiting?: boolean;
		uuid: string;
		paramsClean: Record<string, Primitive>;
	};

	const prepared = calls.map((call) => {
		const argsObj = parseArgs(call.arguments);
		const paramsClean: Record<string, Primitive> = {};
		for (const [k, v] of Object.entries(argsObj ?? {})) {
			const prim = toPrimitive(v);
			if (prim !== undefined) paramsClean[k] = prim;
		}
		// Attach any resolved image payloads _after_ computing paramsClean so that
		// logging / status updates continue to show only the lightweight primitive
		// arguments (e.g. "image_1") while the full data: URLs or image blobs are
		// only sent to the MCP tool server.
		if (argsObj) attachFileRefsToArgs(argsObj, resolveFileRef);
		return { call, argsObj, paramsClean, uuid: randomUUID() };
	});

	/**
	 * A connector call that runs without a card only because its connector marks it read-only: Ask
	 * mode, not already granted, not a managed-browser call, not refused by the blocker. The call
	 * update says so. (A function, hoisted: the Call updates below are emitted before the rest of
	 * the round's state exists.)
	 */
	function ranAsReadOnly(p: (typeof prepared)[number]): boolean {
		if (!toolApproval || toolApproval.policy !== "manual" || p.argsObj === null) return false;
		if (toolBlocker?.blocked(p.call.name)) return false;
		const entry = mapping[p.call.name];
		if (!entry || toolApproval.approvedTools.has(`${entry.server}:${entry.tool}`)) return false;
		return runsWithoutAsking(entry, serverLookup.get(entry.server));
	}

	for (const [index, p] of prepared.entries()) {
		yield {
			type: "update",
			update: {
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Call,
				uuid: p.uuid,
				call: { name: p.call.name, parameters: p.paramsClean },
				// Dispatch checks built-ins first, so the name decides which one runs.
				...(builtinTools?.some((tool) => tool.name === p.call.name)
					? { builtin: true as const }
					: {}),
				...(ranAsReadOnly(p) ? { readOnlyNoAsk: true } : {}),
				...(nested ? { parentUuid: nested.parentUuid } : {}),
				...(p.call.id?.trim() ? { originalId: p.call.id } : {}),
				...(p.call.arguments?.trim() && isValidJsonObject(p.call.arguments)
					? { argumentsRaw: p.call.arguments }
					: {}),
				...(index === 0 && roundReasoning?.trim() ? { reasoning: roundReasoning } : {}),
				// Preamble text is trimmed (unlike reasoning, which stays
				// byte-exact): replay compares it against the trim-normalized
				// visible text from splitReasoning, so persisting leading
				// whitespace would break the dedup match and duplicate the
				// preamble in replayed history.
				...(index === 0 && roundContent?.trim() ? { content: roundContent.trim() } : {}),
			},
		};
		yield {
			type: "update",
			update: {
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.ETA,
				uuid: p.uuid,
				eta: 10,
			},
		};
	}

	// Preload clients per distinct server used in this batch
	const distinctServerNames = Array.from(
		new Set(prepared.map((p) => mapping[p.call.name]?.server).filter(Boolean) as string[])
	);
	const clientMap = new Map<string, Client>();
	await Promise.all(
		distinctServerNames.map(async (name) => {
			const cfg = serverLookup.get(name);
			if (!cfg) return;
			try {
				const client = await getClient(cfg, abortSignal);
				clientMap.set(name, client);
			} catch (e) {
				logger.warn({ server: name, err: String(e) }, "[mcp] failed to connect client");
			}
		})
	);

	// Async queue to stream results in finish order
	function createQueue<T>() {
		const items: T[] = [];
		const waiters: Array<(v: IteratorResult<T>) => void> = [];
		let closed = false;
		return {
			push(item: T) {
				const waiter = waiters.shift();
				if (waiter) waiter({ value: item, done: false });
				else items.push(item);
			},
			close() {
				closed = true;
				let waiter: ((v: IteratorResult<T>) => void) | undefined;
				while ((waiter = waiters.shift())) {
					waiter({ value: undefined, done: true });
				}
			},
			async *iterator() {
				for (;;) {
					if (items.length) {
						const first = items.shift();
						if (first !== undefined) yield first as T;
						continue;
					}
					if (closed) return;
					const value: IteratorResult<T> = await new Promise((res) => waiters.push(res));
					if (value.done) return;
					yield value.value as T;
				}
			},
		};
	}

	const updatesQueue = createQueue<MessageUpdate>();
	const results: TaskResult[] = [];
	let awaitingInput = false;

	const elicitationSink: ElicitationSink | undefined = elicitation && {
		conversationId: elicitation.conversationId,
		...(elicitation.generationId ? { generationId: elicitation.generationId } : {}),
		emit: (update) => updatesQueue.push(update),
	};

	const builtinByName = new Map((builtinTools ?? []).map((tool) => [tool.name, tool]));
	// Positional, not success-conditional: which parking call survives must not depend
	// on a race between concurrent tasks.
	const parkingCalls = prepared.filter((p) => builtinByName.get(p.call.name)?.mayPark);

	// Code mode (ADR 0141): the tools a code run may call through its `tools` module are this turn's
	// own, and each call takes this same function, so the resolver, the approval gate, the blocker,
	// the guard and the audit are the ones a model's call meets. A nested call is never offered
	// `nestedTools` itself (no recursion), and a tool that would park the turn is not callable.
	const nestedGrants = new Set<string>();
	const canNest = (name: string): boolean => {
		if (NESTED_EXCLUDED_TOOLS.has(name)) return false;
		const builtin = builtinByName.get(name);
		if (builtin) return !builtin.mayPark;
		return name in mapping;
	};
	const nestedTools: NestedTools | undefined =
		toolDefinitions && !nested
			? {
					list: () =>
						toolDefinitions
							.filter((d) => canNest(d.function.name))
							.map((d) => ({
								name: d.function.name,
								...(d.function.description ? { description: d.function.description } : {}),
								...(d.function.parameters ? { parameters: d.function.parameters } : {}),
							})),
					async call(name, args, options): Promise<BridgeCallOutcome> {
						if (!canNest(name)) {
							return {
								ok: false,
								kind: "refused",
								error: `${name} is not a tool this turn offers to code. Call tools.list() for the ones it does.`,
							};
						}
						const signal =
							options.signal && abortSignal
								? AbortSignal.any([abortSignal, options.signal])
								: (options.signal ?? abortSignal);
						let outcome: BridgeCallOutcome | undefined;
						for await (const event of executeToolCalls({
							calls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }],
							mapping,
							servers,
							parseArgs,
							resolveFileRef,
							toPrimitive,
							processToolOutput,
							abortSignal: signal,
							unknownToolNotes,
							toolTimeoutMs,
							elicitation,
							owner,
							browserLeases,
							gatewayToken,
							...(freshToken ? { freshToken } : {}),
							builtinTools: (builtinTools ?? []).filter((b) => canNest(b.name)),
							guard,
							clientKind,
							toolBlocker,
							...(toolApproval
								? {
										toolApproval: {
											...toolApproval,
											approvedTools: new Set([...toolApproval.approvedTools, ...nestedGrants]),
										},
									}
								: {}),
							nested: {
								parentUuid: options.parentUuid,
								ask: async (target) => {
									const decision = await options.ask(target);
									if (decision.allow && decision.forConversation) nestedGrants.add(target.tool);
									return decision;
								},
							},
						})) {
							if (event.type === "update") updatesQueue.push(event.update);
							else outcome = event.summary.nestedOutcome;
						}
						return outcome ?? { ok: false, kind: "failed", error: "the call produced no result" };
					},
				}
			: undefined;

	// Decided once, before the round's calls start failing under each other, so
	// a call is refused or run the same way whatever the tasks' timing.
	const refusedByBlocker = new Map<(typeof prepared)[number], string>();
	const refusedTarget = new Map<(typeof prepared)[number], string>();
	for (const p of prepared) {
		if (toolBlocker?.blocked(p.call.name)) {
			refusedByBlocker.set(p, toolBlocker.message(p.call.name));
		}
	}

	// A name for what a call acts on becomes the thing itself before the gate judges it, or the call
	// is refused: what is approved is what runs. See `BuiltinTool.pinTarget`.
	const pinnedArgs = new Map<(typeof prepared)[number], Record<string, unknown>>();
	if (toolApproval) {
		await Promise.all(
			prepared.map(async (p) => {
				const pin = builtinByName.get(p.call.name)?.pinTarget;
				if (!pin || p.argsObj === null || refusedByBlocker.has(p)) return;
				const pinned = await pin(p.argsObj, {
					userId: owner?.userId,
					sessionId: owner?.sessionId,
				}).catch((err) => {
					logger.warn(
						{ tool: p.call.name, err: String(err) },
						"[mcp] could not settle a call's target"
					);
					return {
						error: "What this call acts on could not be checked, so nothing was run. Try again.",
					};
				});
				if ("error" in pinned) refusedTarget.set(p, pinned.error);
				else pinnedArgs.set(p, pinned.args);
			})
		);
	}

	/**
	 * What a call would dispatch as, for gating purposes — an MCP tool (always
	 * gated), the `web_fetch` builtin (gated only for a URL neither the user
	 * nor `web_search` supplied), or `web_fetch_structured` (ADR 0079,
	 * extending ADR 0075's gated set: always gated, with no trusted-URL
	 * exemption — unlike `web_fetch` it never had a legacy auto-run behavior
	 * to preserve). Everything else (ask/wait/execute_code/load_skill/...) is
	 * outside the gated set by deliberate decision, not oversight, and
	 * returns `null` here regardless of `mayPark`, which governs a separate,
	 * unrelated refusal above.
	 */
	function approvalTargetFor(p: (typeof prepared)[number]): ApprovalTarget | null {
		if (p.argsObj === null || refusedByBlocker.has(p) || refusedTarget.has(p)) return null;
		const mappingEntry = mapping[p.call.name];
		// The managed Playwright server has its own gate (ADR 0144): an allowed read never opens the
		// generic MCP card, and a commit opens the browser's card, from the dispatch below.
		if (mappingEntry && isPlaywrightName(mappingEntry.server)) return null;
		if (mappingEntry) {
			return {
				qualifiedName: `${mappingEntry.server}:${mappingEntry.tool}`,
				mcp: { server: mappingEntry.server, toolName: mappingEntry.tool },
			};
		}
		if (
			p.call.name === WEB_FETCH_TOOL_NAME &&
			builtinByName.has(WEB_FETCH_TOOL_NAME) &&
			toolApproval &&
			webFetchNeedsApproval(
				p.argsObj,
				toolApproval.webFetchAllowedUrls,
				toolApproval.webFetchListedPictures
			)
		) {
			return { qualifiedName: WEB_FETCH_TOOL_NAME };
		}
		if (
			p.call.name === WEB_FETCH_STRUCTURED_TOOL_NAME &&
			builtinByName.has(WEB_FETCH_STRUCTURED_TOOL_NAME) &&
			toolApproval
		) {
			return { qualifiedName: WEB_FETCH_STRUCTURED_TOOL_NAME };
		}
		// The administrator can require a click for each image; a grant for the conversation lifts it.
		if (
			p.call.name === GENERATE_IMAGE_TOOL_NAME &&
			builtinByName.has(GENERATE_IMAGE_TOOL_NAME) &&
			toolApproval?.askBeforeImages &&
			parseImageArgs(p.argsObj).ok
		) {
			return {
				qualifiedName: GENERATE_IMAGE_TOOL_NAME,
				alwaysConfirm: !toolApproval.approvedTools.has(GENERATE_IMAGE_TOOL_NAME),
			};
		}
		// Starting or prompting a coding session on the person's machine acts for them: the approval
		// policy gates it like any acting tool (ADR 0106). Reads (`agent_sessions`, `agent_read`) do not.
		if (AGENT_ACTING_TOOLS.has(p.call.name) && builtinByName.has(p.call.name)) {
			const args = pinnedArgs.get(p);
			return { qualifiedName: p.call.name, ...(args ? { args } : {}) };
		}
		// Creating a schedule follows the person's policy like any acting tool (Ask: a card; Allow: run;
		// Auto: the reviewer), but no grant ("for this conversation") covers it. In a turn nobody started
		// it always asks. Proposals the tool would refuse open no card.
		if (
			p.call.name === SCHEDULE_TOOL_NAME &&
			builtinByName.has(SCHEDULE_TOOL_NAME) &&
			parseScheduleToolArgs(p.argsObj, {}).ok
		) {
			// The mode is never looser than this turn's gate: what the card shows, the reviewer reads and
			// `execute` is given is what is made.
			const proposed = (p.argsObj as { permissionMode?: unknown }).permissionMode;
			return {
				qualifiedName: SCHEDULE_TOOL_NAME,
				noStandingGrant: true,
				...(toolApproval?.startedByNobody ? { alwaysConfirm: true } : {}),
				args: {
					...(builtinByName.get(SCHEDULE_TOOL_NAME)?.completeArgs?.(p.argsObj) ?? p.argsObj),
					permissionMode: clampSchedulePermission(
						proposed === "allow" ? "allow" : "ask",
						toolApproval?.policy ?? "manual"
					),
				},
			};
		}
		return null;
	}

	// Every call that needs the person's answer and is not settled otherwise queues up, in call order;
	// only the first opens a prompt this round (ADR 0075: "several calls are approved one at a time" —
	// the old one-park refusal for a second gated call is gone). Precomputed up front, like
	// `parkingCalls` above, so which call is "first" cannot depend on a race between concurrent tasks.
	// What a call comes to (run, card, review, refuse) is the one decision of `approval/decide.ts`
	// (ADR 0154); this loop does what it says. Auto (ADR 0147): a call it sends to `review` goes to the
	// reviewer, all at once, and the ones it is sure of run; the rest stay in the queue for the card, or
	// (nobody to ask, a scheduled run) are refused and the model told so, in words it can act on: the
	// call can't be used here, carry on without it. Cards that always confirm never reach the reviewer.
	const approvalRunKind: RunKind = toolApproval?.unattended
		? "scheduled"
		: nested
			? "nestedCode"
			: "interactive";
	const refusedUnattended = new Map<(typeof prepared)[number], string>();
	const approvalQueue: Array<{ p: (typeof prepared)[number]; target: ApprovalTarget }> = [];
	/** The calls the gate has let run, and how: what a builtin is told in `ctx.cleared`. */
	const cleared = new Map<
		(typeof prepared)[number],
		{ how: "policy" | "person"; target: ApprovalTarget }
	>();
	if (toolApproval) {
		const gate = toolApproval;
		const decided = await Promise.all(
			prepared.map(async (p) => {
				const target = approvalTargetFor(p);
				if (!target) return null;
				const entry = mapping[p.call.name];
				const decision = decide(
					approvalRunKind,
					{
						tool: target.qualifiedName,
						...(target.alwaysConfirm ? { alwaysConfirm: true } : {}),
						...(target.noStandingGrant ? { noStandingGrant: true as const } : {}),
						// A connector's read-only tool runs without a card (ADR 0075); see `ranAsReadOnly`.
						...(entry && runsWithoutAsking(entry, serverLookup.get(entry.server))
							? { readOnly: true }
							: {}),
					},
					{ policy: gate.policy, reviewer: gate.reviewer !== undefined },
					{ approved: gate.approvedTools.has(target.qualifiedName) }
				);
				const settled = await settleReview(
					decision,
					{
						tool: target.qualifiedName,
						args: target.args ?? p.argsObj ?? {},
						...(freshToken ? { freshToken } : {}),
					},
					gate.reviewer,
					{
						signal: abortSignal,
						// A reviewer that fails is a card, never a silent allow.
						onError: (err) =>
							logger.warn(
								{ err: String(err) },
								"[mcp] the tool reviewer failed; the call goes to the user"
							),
					}
				);
				return { p, target, settled };
			})
		);
		for (const entry of decided) {
			if (!entry) continue;
			if (entry.settled.outcome === "card")
				approvalQueue.push({ p: entry.p, target: entry.target });
			else if (entry.settled.outcome === "refuse") {
				refusedUnattended.set(entry.p, entry.settled.message);
			} else cleared.set(entry.p, { how: "policy", target: entry.target });
		}
	}

	// The managed Playwright server's calls run one at a time, in call order: the gate reads
	// facts, may ask, and dispatches, and none of that may interleave with the next call.
	// What the gate staged on a computer for a call (a conversation file for a file field): removed
	// when the call is over, whatever way it ended.
	const gateCleanups = new Map<(typeof prepared)[number], () => Promise<void>>();
	const runCall = async (p: (typeof prepared)[number], index: number): Promise<void> => {
		// Check abort before starting each tool call
		if (abortSignal?.aborted) {
			const message = "Aborted by user";
			results.push({
				index,
				error: message,
				uuid: p.uuid,
				paramsClean: p.paramsClean,
			});
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message,
			});
			return;
		}

		// Refused before the approval prompt and the dispatch: the person is
		// never asked about a call that will not run.
		const blockedMessage = refusedByBlocker.get(p);
		if (blockedMessage !== undefined) {
			logger.warn({ tool: p.call.name }, "[mcp] call refused: the tool is blocked for this turn");
			results.push({ index, error: blockedMessage, uuid: p.uuid, paramsClean: p.paramsClean });
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message: blockedMessage,
			});
			return;
		}

		const refusal = refusedTarget.get(p) ?? refusedUnattended.get(p);
		if (refusal !== undefined) {
			results.push({ index, error: refusal, uuid: p.uuid, paramsClean: p.paramsClean });
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message: refusal,
			});
			return;
		}

		// Never substitute `{}` here: the tool would run with no arguments and answer
		// as though none were needed.
		const argsObj = p.argsObj;
		if (argsObj === null) {
			const message =
				"Invalid tool arguments: the call's arguments arrived cut off or were not a valid JSON object, so nothing was run. Retry with a smaller, complete argument payload (split a large document into several calls).";
			logger.warn({ tool: p.call.name }, "[mcp] tool call had undecodable arguments");
			results.push({
				index,
				error: message,
				uuid: p.uuid,
				paramsClean: p.paramsClean,
			});
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message,
			});
			return;
		}

		const approvalIndex = approvalQueue.findIndex((c) => c.p === p);
		if (approvalIndex > 0) {
			// Queued behind another gated call parking this round: not dispatched
			// yet — it becomes part of that call's pending queue and is popped
			// (run or re-prompted) once that one resolves. See resumeElicitation.ts.
			results.push({ index, awaiting: true, uuid: p.uuid, paramsClean: p.paramsClean });
			return;
		}
		if (approvalIndex === 0 && nested) {
			// A code run's call (ADR 0141, option b): the run waits on the card, nothing parks. An
			// answer of "allow" falls through to the dispatch below; a refusal is the call's error.
			const { target } = approvalQueue[0];
			const decision = await nested.ask({
				toolUuid: p.uuid,
				tool: target.qualifiedName,
				args: target.args ?? argsObj,
				...(target.mcp ? { mcp: target.mcp } : {}),
			});
			if (!decision.allow) {
				results.push({ index, error: decision.reason, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message: decision.reason,
				});
				return;
			}
			cleared.set(p, { how: "person", target });
		} else if (approvalIndex === 0) {
			const { target } = approvalQueue[0];
			const queue: QueuedApprovalCall[] = approvalQueue
				.slice(1)
				.map(({ p: queued, target: t }) => ({
					toolUuid: queued.uuid,
					toolCallId: queued.call.id,
					tool: t.qualifiedName,
					args: t.args ?? queued.argsObj ?? {},
					...(t.mcp ? { mcp: t.mcp } : {}),
				}));

			const opened = elicitationSink
				? await openToolApprovalPrompt({
						sink: elicitationSink,
						toolUuid: p.uuid,
						toolCallId: p.call.id,
						messageId: elicitation?.messageId ?? "",
						tool: target.qualifiedName,
						args: target.args ?? argsObj,
						...(target.mcp ? { mcp: target.mcp } : {}),
						queue,
						userId: owner?.userId,
						sessionId: owner?.sessionId,
						signal: abortSignal,
					})
				: { opened: false as const, reason: "no chat to ask" };

			if (!opened.opened) {
				const message = `Tool approval could not be shown (${opened.reason}).`;
				results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message,
				});
				return;
			}

			if (elicitation?.conversationId && elicitation.messageId) {
				const stateUpdate = await turnAwaitingInput({
					conversationId: elicitation.conversationId,
					messageId: elicitation.messageId,
					producerId: elicitation.generationId ?? "",
					...(owner?.userId ? { userId: owner.userId } : {}),
					...(owner?.sessionId ? { sessionId: owner.sessionId } : {}),
				});
				elicitationSink?.emit(stateUpdate);
			}
			awaitingInput = true;
			results.push({ index, awaiting: true, uuid: p.uuid, paramsClean: p.paramsClean });
			return;
		}

		const builtin = builtinByName.get(p.call.name);
		if (builtin) {
			// A round parks on one prompt, so a second would never be shown and its call would
			// never get a result — which providers reject on the next turn.
			if (builtin.mayPark && parkingCalls.indexOf(p) > 0) {
				const message =
					builtin.parkRefusalMessage ?? "Only one call that waits on the user can run per turn.";
				results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message,
				});
				return;
			}

			try {
				const gateCleared = cleared.get(p);
				const outcome = await builtin.execute(gateCleared?.target.args ?? argsObj, {
					...(gateCleared ? { cleared: gateCleared.how } : {}),
					uuid: p.uuid,
					toolCallId: p.call.id,
					conversationId: elicitation?.conversationId,
					userId: owner?.userId,
					sessionId: owner?.sessionId,
					messageId: elicitation?.messageId,
					generationId: elicitation?.generationId,
					elicitationSink,
					abortSignal,
					...(nestedTools ? { nestedTools } : {}),
					...(freshToken ? { freshToken } : {}),
				});

				if ("awaitingInput" in outcome) {
					awaitingInput = true;
					results.push({ index, awaiting: true, uuid: p.uuid, paramsClean: p.paramsClean });
					return;
				}
				if ("error" in outcome) {
					results.push({ index, error: outcome.error, uuid: p.uuid, paramsClean: p.paramsClean });
					updatesQueue.push({
						type: MessageUpdateType.Tool,
						subtype: MessageToolUpdateType.Error,
						uuid: p.uuid,
						message: outcome.error,
					});
					return;
				}

				results.push({
					index,
					output: outcome.resultText,
					...(outcome.images?.length ? { images: outcome.images, imagesOf: outcome.imagesOf } : {}),
					uuid: p.uuid,
					paramsClean: p.paramsClean,
				});
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Result,
					uuid: p.uuid,
					result: {
						status: ToolResultStatus.Success,
						call: { name: p.call.name, parameters: p.paramsClean },
						outputs: [{ text: outcome.resultText }],
						display: true,
						// Stored with the result so a later replay does not have to guess from the name.
						external: isExternalTool(p.call.name, true),
					},
				});
				for (const update of outcome.extraUpdates ?? []) {
					updatesQueue.push(update);
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				logger.warn({ tool: p.call.name, err: message }, "[builtin] tool call failed");
				if (!abortSignal?.aborted) toolBlocker?.recordFailure(p.call.name, message);
				results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message,
				});
			}
			return;
		}

		const mappingEntry = mapping[p.call.name];
		if (!mappingEntry) {
			const message = unknownToolNotes?.[p.call.name] ?? `Unknown MCP function: ${p.call.name}`;
			results.push({
				index,
				error: message,
				uuid: p.uuid,
				paramsClean: p.paramsClean,
			});
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message,
			});
			return;
		}
		const serverCfg = serverLookup.get(mappingEntry.server);
		if (!serverCfg) {
			const message = `Unknown MCP server: ${mappingEntry.server}`;
			results.push({
				index,
				error: message,
				uuid: p.uuid,
				paramsClean: p.paramsClean,
			});
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message,
			});
			return;
		}
		const client = clientMap.get(mappingEntry.server);

		// The managed Playwright server (ADR 0144): Cerea's gate judges the call before it is
		// dispatched. A refusal is an ordinary tool error the model recovers from: it does not stop
		// the turn, and it is not a failure of the tool, so the blocker is not told.
		let playwright: ReturnType<typeof playwrightStateFor> | undefined;
		let gatedArgs: Record<string, unknown> = argsObj;
		if (isPlaywrightName(mappingEntry.server)) {
			// One browser per computer: the run takes the computer's lease before anything else
			// touches the page, the gate's own fact-reading calls included.
			const busy = browserLeases ? await browserLeases.ensure(serverCfg.url) : undefined;
			if (busy !== undefined) {
				results.push({ index, error: busy, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message: busy,
				});
				return;
			}
			const state = playwrightStateFor(
				playwrightKey({ serverCfg, conversationId: elicitation?.conversationId?.toString() })
			);
			let refusal: string | undefined;
			let deps: Awaited<ReturnType<typeof playwrightDepsFor>> | undefined;
			try {
				deps = await playwrightDepsFor({
					serverCfg,
					client,
					signal: abortSignal,
					sink: elicitationSink,
					toolUuid: p.uuid,
					userId: owner?.userId,
					conversationId: elicitation?.conversationId?.toString(),
					messageId: elicitation?.messageId,
					policy: toolApproval?.policy,
					unattended: toolApproval?.unattended,
					rules: browserSettings().rules,
					taskGrants: browserLeases?.grants,
				});
				const verdict = await judgePlaywrightCall(state, deps, mappingEntry.tool, argsObj);
				if (!verdict.allow) refusal = verdict.message;
				else {
					// A staged file's path replaces the reference in what is sent; the card, the stored
					// call and the logs keep the reference.
					if (verdict.args) gatedArgs = verdict.args;
					if (verdict.cleanup) gateCleanups.set(p, verdict.cleanup);
				}
			} catch (err) {
				logger.warn(
					{ err: String(err) },
					"[browser] the Playwright gate failed; the call was not run"
				);
				refusal = abortSignal?.aborted
					? "Aborted by user"
					: "REFUSED. Cerea could not check this browser action, so it was not run. Try again, or stop.";
			} finally {
				deps?.done?.();
			}
			if (refusal !== undefined) {
				results.push({ index, error: refusal, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message: refusal,
				});
				return;
			}
			playwright = state;
		}

		// `{"$file": ...}` references become the file's content only here, after approval and
		// just before the call: the card, the guard, the stored message and the logs all keep the
		// reference. A refusal (unknown, withheld, too big) is an ordinary tool error and nothing
		// was dispatched or booked.
		const fileRefs = await resolveFileReferences(
			gatedArgs,
			elicitation?.conversationId
				? { conversationId: elicitation.conversationId, messageId: elicitation.messageId }
				: undefined
		);
		if (!fileRefs.ok) {
			results.push({ index, error: fileRefs.error, uuid: p.uuid, paramsClean: p.paramsClean });
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message: fileRefs.error,
			});
			return;
		}
		const callArgs = fileRefs.args;

		// Consulted before anything leaves the process: a refusal is an ordinary
		// tool error the model recovers from, and nothing was dispatched.
		let guardTicket: unknown;
		if (guard) {
			const verdict = await guard.before({
				serverUrl: serverCfg.url,
				tool: mappingEntry.tool,
				fnName: p.call.name,
				// The content the connector will get, so the schema preflight checks what is sent
				// (a string parameter must not see the `{"$file": ...}` object). The card, the stored
				// call and the logs keep `argsObj`, the reference.
				args: callArgs,
				callUuid: p.uuid,
			});
			if (verdict.update) updatesQueue.push(verdict.update);
			if (!verdict.allow) {
				results.push({
					index,
					error: verdict.message,
					uuid: p.uuid,
					paramsClean: p.paramsClean,
				});
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message: verdict.message,
				});
				return;
			}
			guardTicket = verdict.ticket;
		}

		try {
			logger.debug(
				{ server: mappingEntry.server, tool: mappingEntry.tool, parameters: p.paramsClean },
				"[mcp] invoking tool"
			);
			const rawResponse: McpToolTextResponse = await callMcpTool(
				serverCfg,
				mappingEntry.tool,
				callArgs,
				{
					client,
					signal: abortSignal,
					timeoutMs: effectiveTimeoutMs,
					...(clientKind ? { clientKind } : {}),
					...(elicitationSink ? { elicitation: { sink: elicitationSink, toolUuid: p.uuid } } : {}),
					onProgress: (progress) => {
						updatesQueue.push({
							type: MessageUpdateType.Tool,
							subtype: MessageToolUpdateType.Progress,
							uuid: p.uuid,
							progress: progress.progress,
							total: progress.total,
							message: progress.message,
						});
					},
				}
			);
			// Files the tool returned are stored once as conversation files and leave the result as notes:
			// the model, the guard and the stored message never carry their bytes.
			const resultFiles = rawResponse.inputRequired
				? undefined
				: await saveResultFiles(
						{
							text: rawResponse.text ?? "",
							structured: rawResponse.structured,
							content: rawResponse.content,
						},
						{
							conversationId: elicitation?.conversationId,
							userId: owner?.userId,
							messageId: elicitation?.messageId,
							tool: p.call.name,
							args: p.paramsClean,
						}
					);
			const toolResponse: McpToolTextResponse = resultFiles
				? {
						...rawResponse,
						text: resultFiles.text,
						structured: resultFiles.structured,
						content: resultFiles.content,
					}
				: rawResponse;
			if (toolResponse.inputRequired) {
				// A guarded call must not park: the resume path re-invokes the tool
				// without consulting any guard, so its booking would go stale and the
				// re-run would be ungated. Decline the prompt and settle the books.
				if (nested || (guardTicket !== undefined && !guard?.allowParking)) {
					if (guardTicket !== undefined) {
						const update = await guard?.after(guardTicket, { status: "elicited" });
						if (update) updatesQueue.push(update);
					}
					const message = nested
						? "The tool asked for interactive input mid-call, which code cannot answer. Retry with complete arguments, or ask the person in your own words."
						: "The tool asked for interactive input mid-call, which this call is not allowed to wait on. Nothing was charged or submitted. Retry with complete arguments.";
					results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
					updatesQueue.push({
						type: MessageUpdateType.Tool,
						subtype: MessageToolUpdateType.Error,
						uuid: p.uuid,
						message,
					});
					return;
				}
				const opened = elicitationSink
					? await openDurableElicitation({
							sink: elicitationSink,
							server: mappingEntry.server,
							toolUuid: p.uuid,
							pending: {
								tool: mappingEntry.tool,
								args: argsObj,
								messageId: elicitation?.messageId ?? "",
								toolCallId: p.call.id,
								toolUuid: p.uuid,
							},
							inputRequired: toolResponse.inputRequired,
						})
					: { opened: false, reason: "no chat to ask" };

				if (opened.opened) {
					// A shown prompt parks the turn on the user — the same lifecycle
					// transition the ask tool records (see turnState.ts). Without it
					// the route's ending CAS reads the state as still-running and
					// marks the turn done, closing every subscription while the
					// prompt is open — an answer from another tab then streams into
					// nothing. Covers re-parks too: every open lands here.
					if (elicitation?.conversationId && elicitation.messageId) {
						const stateUpdate = await turnAwaitingInput({
							conversationId: elicitation.conversationId,
							messageId: elicitation.messageId,
							producerId: elicitation.generationId ?? "",
							...(owner?.userId ? { userId: owner.userId } : {}),
							...(owner?.sessionId ? { sessionId: owner.sessionId } : {}),
						});
						elicitationSink?.emit(stateUpdate);
					}
					awaitingInput = true;
					results.push({ index, awaiting: true, uuid: p.uuid, paramsClean: p.paramsClean });
					return;
				}

				const message = `The tool asked for input that could not be shown (${opened.reason}).`;
				logger.warn(
					{ server: mappingEntry.server, tool: mappingEntry.tool, reason: opened.reason },
					"[mcp] could not open a durable elicitation"
				);
				results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message,
				});
				return;
			}

			const { annotated: toolText } = processToolOutput(toolResponse.text ?? "");
			// Which file each reference stood for, for the model to check (not sent to the connector).
			let annotated = withFileRefNotes(toolText, fileRefs.notes);

			if (guardTicket !== undefined) {
				// Raw text, not the annotated form: the guard parses identifiers out
				// of it and source markers could split one.
				const update = await guard?.after(
					guardTicket,
					toolResponse.isError
						? { status: "error", text: toolResponse.text ?? "" }
						: { status: "success", text: toolResponse.text ?? "" }
				);
				if (update) updatesQueue.push(update);
			}

			if (toolResponse.isError) {
				if (playwright) {
					observePlaywrightResult(playwright, mappingEntry.tool, argsObj, {
						text: toolResponse.text ?? "",
						isError: true,
					});
				}
				const message = annotated.trim() || "The tool reported an error with no message.";
				logger.warn(
					{ server: mappingEntry.server, tool: mappingEntry.tool, err: message },
					"[mcp] tool returned an error result"
				);
				toolBlocker?.recordFailure(p.call.name, message);
				results.push({
					index,
					error: message,
					uuid: p.uuid,
					paramsClean: p.paramsClean,
				});
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message,
				});
				return;
			}

			logger.debug(
				{ server: mappingEntry.server, tool: mappingEntry.tool },
				"[mcp] tool call completed"
			);
			// What the page showed becomes what the gate judges the next call against.
			if (playwright) {
				observePlaywrightResult(playwright, mappingEntry.tool, argsObj, {
					text: toolResponse.text ?? "",
					isError: false,
				});
				// A download the call finished goes into the conversation like a `browse` download.
				const downloaded = elicitation?.conversationId
					? parseDownloadEvents(toolResponse.text ?? "")
					: [];
				if (downloaded.length > 0 && elicitation?.conversationId) {
					const files = await savePlaywrightDownloads(downloaded, {
						serverCfg,
						conversationId: elicitation.conversationId,
						...(gatewayToken ? { token: gatewayToken } : {}),
						emitFile: (update) => updatesQueue.push(update),
						maxBytes: browserSettings().maxFileBytes,
						signal: abortSignal,
					});
					annotated = `${annotated}\n\n${downloadNotes(files)}`;
				}
			}
			// A tool linked to an MCP App page: read and kept for the card. Never fails the call.
			const app = await appSnapshotFor({
				server: serverCfg,
				tool: mappingEntry.tool,
				conversationId: elicitation?.conversationId,
				userId: owner?.userId,
				messageId: elicitation?.messageId,
				signal: abortSignal,
			});
			results.push({
				index,
				output: annotated,
				structured: toolResponse.structured,
				blocks: toolResponse.content,
				uuid: p.uuid,
				paramsClean: p.paramsClean,
			});
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Result,
				uuid: p.uuid,
				result: {
					status: ToolResultStatus.Success,
					call: { name: p.call.name, parameters: p.paramsClean },
					outputs: [
						{
							text: annotated ?? "",
							structured: toolResponse.structured,
							content: toolResponse.content,
						},
					],
					display: true,
					external: true,
					...(app ? { app } : {}),
				},
			});
			if (resultFiles?.refs.length) {
				// Listed like any produced file: the same record a run's files ride on.
				updatesQueue.push({
					type: MessageUpdateType.CodeExecution,
					subtype: MessageCodeExecutionUpdateType.Outputs,
					runKey: `${p.call.name}:${randomUUID()}`,
					files: resultFiles.refs,
				});
			}
		} catch (err) {
			// The call may have changed what is open: the gate forgets the dialog it knew of.
			if (playwright) {
				observePlaywrightResult(playwright, mappingEntry.tool, argsObj, {
					text: "",
					isError: true,
				});
			}
			if (guardTicket !== undefined) {
				// Whether the server acted is unknown from here — the guard decides
				// what that means for its books.
				const update = await guard?.after(guardTicket, { status: "transport_error" });
				if (update) updatesQueue.push(update);
			}
			const errMsg = err instanceof Error ? err.message : String(err);
			const errName = err instanceof Error ? err.name : "";
			const isAbortError =
				abortSignal?.aborted ||
				errName === "AbortError" ||
				errName === "APIUserAbortError" ||
				errMsg === "Request was aborted." ||
				errMsg === "This operation was aborted";
			const message = isAbortError ? "Aborted by user" : errMsg;

			if (isAbortError) {
				logger.debug(
					{ server: mappingEntry.server, tool: mappingEntry.tool },
					"[mcp] tool call aborted by user"
				);
			} else {
				logger.warn(
					{ server: mappingEntry.server, tool: mappingEntry.tool, err: message },
					"[mcp] tool call failed"
				);
				toolBlocker?.recordFailure(p.call.name, message);
			}
			results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message,
			});
		}
	};
	const tasks = prepared.map((p, index) => {
		const server = mapping[p.call.name]?.server;
		if (!server || !isPlaywrightName(server) || p.argsObj === null) return runCall(p, index);
		const serverCfg = serverLookup.get(server);
		if (!serverCfg) return runCall(p, index);
		const state = playwrightStateFor(
			playwrightKey({ serverCfg, conversationId: elicitation?.conversationId?.toString() })
		);
		return enterPlaywright(state).then(async (release) => {
			try {
				await runCall(p, index);
			} finally {
				try {
					await gateCleanups.get(p)?.();
				} catch {
					// galopin sweeps what is left; a failed removal never fails the call
				}
				release();
			}
		});
	});

	// kick off and stream as they finish
	Promise.allSettled(tasks).then(() => updatesQueue.close());

	for await (const update of updatesQueue.iterator()) {
		yield { type: "update", update };
	}

	// Collate outputs in original call order
	results.sort((a, b) => a.index - b.index);
	const pictures: ToolPictures[] = [];
	for (const r of results) {
		const name = prepared[r.index].call.name;
		const id = prepared[r.index].call.id;
		if (r.awaiting) continue;
		// What an external tool returns is marked as data for the model; the stored
		// run and the card keep the plain text. Errors stay plain: callers read their
		// "Error: " prefix, and an empty result has nothing to mark.
		const external = isExternalTool(name, builtinByName.has(name));
		const mark = (text: string) => (external ? markUntrustedResult(name, text) : text);
		if (!r.error) {
			const output = r.output ?? "";
			toolRuns.push({ name, parameters: r.paramsClean, output });
			// For the LLM follow-up call, we keep only the textual output
			toolMessages.push({ role: "tool", tool_call_id: id, content: mark(output) });
			if (r.images?.length) pictures.push({ id, name, subject: r.imagesOf, images: r.images });
		} else {
			// Communicate error to LLM so it doesn't hallucinate success
			toolMessages.push({
				role: "tool",
				tool_call_id: id,
				content: `Error: ${r.error}`,
			});
		}
	}

	// A tool message holds text only on OpenAI-compatible APIs, so the pictures a builtin returned follow
	// the round's tool messages as an assistant bridge and one user message of image parts: the model's
	// next request carries them, and roles still alternate (tool, assistant, user).
	if (pictures.length > 0) {
		toolMessages.push(...pictureMessages(await fitPictures(pictures, imageProcessor, imageBudget)));
	}

	let nestedOutcome: BridgeCallOutcome | undefined;
	if (nested) {
		const only = results[0];
		nestedOutcome = !only
			? { ok: false, kind: "failed", error: "the call produced no result" }
			: only.awaiting
				? { ok: false, kind: "failed", error: "the call could not finish without the person" }
				: only.error !== undefined
					? { ok: false, kind: nestedFailureKind(only.error), error: only.error }
					: {
							ok: true,
							text: only.output ?? "",
							...(only.structured !== undefined ? { structured: only.structured } : {}),
						};
	}
	yield {
		type: "complete",
		summary: {
			toolMessages,
			toolRuns,
			...(awaitingInput ? { awaitingInput: true } : {}),
			...(nestedOutcome ? { nestedOutcome } : {}),
		},
	};
}
