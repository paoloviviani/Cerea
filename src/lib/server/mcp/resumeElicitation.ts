import { userIdOfOwner } from "#lib/server/identity/personKey.ts";
import { codeAgentsAccessFor } from "#lib/server/codeEnabled.ts";
import { randomUUID } from "node:crypto";
import type { ObjectId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import { callMcpTool, getMcpToolTimeoutMs } from "./httpClient";
import { saveResultFiles } from "./resultFiles";
import { appSnapshotFor } from "./apps/snapshot";
import { openDurableElicitation, takeResumableElicitation } from "./elicitation";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageElicitationUpdateType,
	MessageToolUpdateType,
	MessageUpdateType,
} from "#lib/types/MessageUpdate.ts";
import type { MessageUpdate } from "#lib/types/MessageUpdate.ts";
import type { McpServerConfig } from "./httpClient";
import { billToHeader } from "#lib/server/billTo.ts";
import {
	generateImages,
	imageCapError,
	imageResultText,
	parseImageArgs,
} from "#lib/server/imageGeneration.ts";
import { ASK_USER_QUESTION_TOOL_NAME, answerToToolResult } from "#lib/server/askUserQuestion.ts";
import { requestedAddress } from "#lib/utils/webAddress.ts";
import {
	WEB_FETCH_TOOL_NAME,
	fetchedPictureUpdate,
	performFetch,
} from "#lib/server/textGeneration/builtinTools/webFetchTool.ts";
import {
	WEB_FETCH_STRUCTURED_TOOL_NAME,
	performAccessibilitySnapshot,
	type FetchOutcome,
} from "#lib/server/textGeneration/builtinTools/webFetchStructuredTool.ts";
import {
	openToolApprovalPrompt,
	TOOL_APPROVAL_CONVERSATION,
	TOOL_APPROVAL_SCOPE_FIELD,
} from "#lib/server/textGeneration/builtinTools/toolApproval.ts";
import type { PendingToolApprovalCall, QueuedApprovalCall } from "#lib/types/McpElicitation.ts";
import {
	decideSubAgentRun,
	noteOpenAsk,
} from "#lib/server/textGeneration/builtinTools/subAgentApprovals.ts";
import { collections } from "#lib/server/database.ts";
import {
	resolveFileReferences,
	withFileRefNotes,
} from "#lib/server/textGeneration/mcp/fileReferences.ts";
import { GENERATE_IMAGE_TOOL_NAME } from "#lib/server/textGeneration/builtinTools/generateImageTool.ts";
import {
	AGENT_ACTING_TOOLS,
	runAgentSessionTool,
} from "#lib/server/textGeneration/builtinTools/agentSessionTools.ts";
import {
	SCHEDULE_TOOL_NAME,
	createScheduleFromChat,
} from "#lib/server/textGeneration/builtinTools/scheduleTool.ts";
import type { PictureOwner } from "#lib/server/textGeneration/builtinTools/fetchedPicture.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { findSettings } from "#lib/server/settingsStore.ts";

/** One queued (or originally parked) tool-approval call, ready to run or to be denied. */
type ApprovableCall = Pick<QueuedApprovalCall, "tool" | "args" | "mcp">;

/**
 * Every non-MCP gated builtin (ADR 0075's `web_fetch`, ADR 0079's
 * `web_fetch_structured`), keyed by the same name the approval grant uses.
 * Re-issuing one of these is calling the same standalone function
 * `execute()` calls, not going through the builtin-dispatch machinery —
 * there is no `execute()` to call back into here, only the underlying
 * operation and an outcome shaped like `performFetch`'s.
 *
 * This table used to carry two more entries, `screenshot` and `page_to_pdf`
 * — both removed before shipping (ADR 0079), so their `performX` functions
 * and the deliverable-owner plumbing they needed here (`conversationId`,
 * `userId`) went with them. The name-keyed dispatch itself predates and
 * outlives both: it replaced `runApprovedCall`'s old `if (!call.mcp)`
 * branch, which assumed `web_fetch` unconditionally and would have
 * mis-dispatched any other approved non-MCP builtin — a latent bug in ADR
 * 0075's framework that only a second gated builtin could expose.
 */
const NON_MCP_GATED_TOOLS: Record<
	string,
	(
		url: string,
		args: Record<string, unknown>,
		token?: string,
		/** The chat the call belongs to, where a fetched picture is kept. */
		owner?: PictureOwner
	) => Promise<{ result: FetchOutcome; finalUrl?: string; file?: PersistedDeliverableRef }>
> = {
	// The token is the approving person's, from their own POST. Where a resume
	// runs without a request (the sweeper) there is none, and a document fetch
	// says to approve it again from the conversation rather than returning bytes.
	[WEB_FETCH_TOOL_NAME]: (url, args, token, owner) =>
		performFetch(url, {
			offset: args.offset as number,
			token,
			owner,
			// Kept like any page read in the chat, so that its pictures do not ask again.
			...(owner?.conversationId
				? { persist: { conversationId: owner.conversationId, userId: owner.userId } }
				: {}),
			render: args.render === true,
		}),
	[WEB_FETCH_STRUCTURED_TOOL_NAME]: (url) => performAccessibilitySnapshot(url),
};

/**
 * An approved `generate_image` call: the person's click is the only thing that spends it, so it
 * runs here (the model's own turn is over). Resolved as the approving person, with their bill-to.
 */
async function generateApprovedImages(
	args: Record<string, unknown>,
	owner: {
		conversationId: ObjectId;
		userId?: ObjectId;
		messageId?: string;
		/** Images made so far by the calls this one click clears: the turn's cap holds across them. */
		imageBudget?: { made: number };
	},
	token: string | undefined,
	signal?: AbortSignal
): Promise<{ text: string; extraUpdates: MessageUpdate[] } | { error: string }> {
	const parsed = parseImageArgs(args);
	if (!parsed.ok) return { error: parsed.error };
	if (owner.imageBudget) {
		const capped = imageCapError(owner.imageBudget.made, parsed.n);
		if (capped) return { error: capped };
		// Counted before the call, as in the tool: a failed attempt may still have been billed.
		owner.imageBudget.made += parsed.n;
	}
	if (!token) {
		return {
			error:
				"The image was approved, but this answer arrived without the person's sign-in, so it was not made. Ask again.",
		};
	}
	const settings = owner.userId
		? await findSettings(
				{ userId: owner.userId },
				{ projection: { billingOrganization: 1 } }
			).catch(() => null)
		: null;
	const result = await generateImages({
		token,
		prompt: parsed.prompt,
		size: parsed.size,
		n: parsed.n,
		conversationId: owner.conversationId,
		userId: owner.userId,
		messageId: owner.messageId,
		billHeaders: billToHeader(settings?.billingOrganization),
		signal,
	});
	if (!result.ok) return { error: result.error };
	return {
		// The resumed round does not show images back to the model: it was approved from a card.
		text: imageResultText(result, false),
		extraUpdates: [
			{
				type: MessageUpdateType.CodeExecution,
				subtype: MessageCodeExecutionUpdateType.Outputs,
				runKey: `${GENERATE_IMAGE_TOOL_NAME}:${randomUUID()}`,
				files: result.files.map((file) => file.ref),
			},
		],
	};
}

/** Refusal fed back to the model exactly like OpenWebUI's deny behavior. */
function toolApprovalDenied(toolUuid: string, tool: string): MessageUpdate {
	return {
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Error,
		uuid: toolUuid,
		message: `The user declined to run ${tool}.`,
	};
}

/**
 * The servers an approved call may run on: the caller's resolved connectors for this person
 * (`locals.mcp.servers`), and nothing else. Fails closed (ADR 0104): a connector switched off
 * since the call was parked, or a caller that could not resolve the person's connectors, runs
 * nothing, rather than falling back to every server the deployment offers.
 */
async function serversForResume(extraServers: McpServerConfig[]): Promise<McpServerConfig[]> {
	return extraServers;
}

/**
 * Runs a call the tool-approval gate has already cleared — accepted just now,
 * or auto-cleared because an earlier item in the same queue granted this
 * exact tool "for the conversation". A non-MCP gated tool re-issues through
 * its standalone `performX` function (`NON_MCP_GATED_TOOLS`; no builtin
 * dispatch machinery involved, same as `web_fetch` always worked); an MCP
 * call re-issues through `callMcpTool` directly. Never throws: every failure
 * becomes a Tool Error update, which the model reads and can recover from.
 */
async function runApprovedCall(
	call: ApprovableCall,
	toolUuid: string,
	extraServers: McpServerConfig[],
	signal?: AbortSignal,
	token?: string,
	owner?: {
		conversationId: ObjectId;
		userId?: ObjectId;
		messageId?: string;
		imageBudget?: { made: number };
		/** The approving person's own sign-in session: what the 7-day rule of `agent_*` reads. */
		sessionId?: string;
	},
	/** Updates that belong next to the result (a generated image's file listing). */
	sideUpdates?: MessageUpdate[]
): Promise<MessageUpdate> {
	if (!call.mcp && call.tool === GENERATE_IMAGE_TOOL_NAME) {
		const made = owner
			? await generateApprovedImages(call.args, owner, token, signal)
			: ({ error: "There is no conversation to keep the image in." } as const);
		if ("error" in made) {
			return {
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: toolUuid,
				message: made.error,
			};
		}
		sideUpdates?.push(...made.extraUpdates);
		return {
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Result,
			uuid: toolUuid,
			result: {
				status: ToolResultStatus.Success,
				call: { name: GENERATE_IMAGE_TOOL_NAME, parameters: {} },
				outputs: [{ text: made.text }],
				display: true,
				external: false,
			},
		};
	}
	if (!call.mcp && AGENT_ACTING_TOOLS.has(call.tool)) {
		// The person's click runs the call, as them: the same body the tool's `execute` runs.
		const made = owner
			? await runAgentSessionTool(call.tool, call.args, {
					userId: owner.userId,
					conversationId: owner.conversationId,
					sessionId: owner.sessionId,
					// The click may come long after the turn: the gateway is asked again.
					access: () => codeAgentsAccessFor({ sessionId: owner.sessionId ?? "", token }),
				}).catch((err) => ({ error: err instanceof Error ? err.message : String(err) }))
			: { error: "There is no conversation to run this from." };
		if ("error" in made) {
			return {
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: toolUuid,
				message: made.error,
			};
		}
		sideUpdates?.push(...(made.extraUpdates ?? []));
		return {
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Result,
			uuid: toolUuid,
			result: {
				status: ToolResultStatus.Success,
				call: { name: call.tool, parameters: {} },
				outputs: [{ text: made.text }],
				display: true,
				external: false,
			},
		};
	}
	if (!call.mcp && call.tool === SCHEDULE_TOOL_NAME) {
		// The person's click on the schedule card: the call runs here.
		const made = owner
			? await createScheduleFromChat({
					confirmed: true,
					args: call.args,
					conversationId: owner.conversationId,
					userId: owner.userId,
					token,
					sessionId: owner.sessionId,
				}).catch((err) => ({ error: err instanceof Error ? err.message : String(err) }))
			: { error: "There is no conversation to schedule from." };
		return "error" in made
			? {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: toolUuid,
					message: made.error,
				}
			: {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Result,
					uuid: toolUuid,
					result: {
						status: ToolResultStatus.Success,
						call: { name: SCHEDULE_TOOL_NAME, parameters: {} },
						outputs: [{ text: made.text }],
						display: true,
						external: false,
					},
				};
	}
	if (!call.mcp) {
		const url =
			requestedAddress(call.args.url) ?? (typeof call.args.url === "string" ? call.args.url : "");
		const runner = NON_MCP_GATED_TOOLS[call.tool];
		if (!runner) {
			return {
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: toolUuid,
				message: `Unknown tool: ${call.tool}`,
			};
		}
		const { result, file } = await runner(url, call.args, token, owner);
		if (file) sideUpdates?.push(fetchedPictureUpdate(file));
		return "error" in result
			? {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: toolUuid,
					message: result.error,
				}
			: {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Result,
					uuid: toolUuid,
					result: {
						status: ToolResultStatus.Success,
						call: { name: call.tool, parameters: { url } },
						outputs: [{ text: result.resultText }],
						display: true,
						external: true,
					},
				};
	}

	const { mcp } = call;
	const server = (await serversForResume(extraServers)).find((s) => s.name === mcp.server);
	if (!server) {
		return {
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Error,
			uuid: toolUuid,
			message: `Unknown MCP server: ${mcp.server}`,
		};
	}

	// The call kept its `{"$file": ...}` references (the card showed them); the content is read now.
	const fileRefs = await resolveFileReferences(
		call.args,
		owner?.conversationId
			? { conversationId: owner.conversationId, messageId: owner.messageId }
			: undefined
	);
	if (!fileRefs.ok) {
		return {
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Error,
			uuid: toolUuid,
			message: fileRefs.error,
		};
	}

	try {
		const raw = await callMcpTool(server, mcp.toolName, fileRefs.args, {
			signal,
			timeoutMs: getMcpToolTimeoutMs(),
		});
		// Files the tool returned are stored and leave the result as notes (see resultFiles.ts).
		const saved = raw.inputRequired
			? undefined
			: await saveResultFiles(raw, {
					conversationId: owner?.conversationId,
					userId: owner?.userId,
					messageId: owner?.messageId,
					tool: mcp.toolName,
					args: call.args,
				});
		const response = saved
			? { ...raw, text: saved.text, structured: saved.structured, content: saved.content }
			: raw;
		if (saved?.refs.length) {
			sideUpdates?.push({
				type: MessageUpdateType.CodeExecution,
				subtype: MessageCodeExecutionUpdateType.Outputs,
				runKey: `${mcp.toolName}:${randomUUID()}`,
				files: saved.refs,
			});
		}
		// A tool that asks for MORE input mid-call, on top of the approval it just
		// cleared, is a double-elicitation this resume path does not support: the
		// resume has no guard booking and no round left to re-park cleanly.
		if (response.inputRequired) {
			return {
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: toolUuid,
				message:
					"The tool asked for interactive input on top of the approval it was just granted, " +
					"which this call cannot wait on. Nothing further was submitted. Retry with complete arguments.",
			};
		}
		if (response.isError) {
			return {
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: toolUuid,
				message: withFileRefNotes(
					response.text || "The tool reported an error with no message.",
					fileRefs.notes
				),
			};
		}
		// A tool linked to an MCP App page: read and kept for the card. Never fails the call.
		const app = await appSnapshotFor({
			server,
			tool: mcp.toolName,
			conversationId: owner?.conversationId,
			userId: owner?.userId,
			messageId: owner?.messageId,
			signal,
		});
		return {
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Result,
			uuid: toolUuid,
			result: {
				status: ToolResultStatus.Success,
				call: { name: mcp.toolName, parameters: {} },
				outputs: [
					{
						text: withFileRefNotes(response.text ?? "", fileRefs.notes),
						structured: response.structured,
						content: response.content,
					},
				],
				display: true,
				external: true,
				...(app ? { app } : {}),
			},
		};
	} catch (err) {
		logger.warn({ err, tool: mcp.toolName }, "[mcp] resumed approved call failed");
		return {
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Error,
			uuid: toolUuid,
			message: err instanceof Error ? err.message : String(err),
		};
	}
}

/**
 * Re-issue the tool call a durable prompt parked, now that it has an answer.
 *
 * The 2026-era server kept no state — `requestState` and the answers are the whole
 * continuation — so this runs anywhere, on any connection, however long afterwards.
 * Returns the update rather than writing it: the caller feeds it through the run's normal
 * update path, so it streams, persists, and lands in the writer's snapshot together —
 * writing it separately would be overwritten by the next materialise.
 */
export async function resumeParkedToolCall({
	conversationId,
	elicitationId,
	generationId,
	extraServers = [],
	signal,
	token,
	viaServer = false,
	sessionId,
}: {
	conversationId: ObjectId;
	elicitationId: string;
	generationId?: string;
	/**
	 * The server's own resume (the parked sweeper). A tool approval is applied only this way: the
	 * answer queues a parked row, so the approved call runs even when the tab that clicked is gone,
	 * and a browser's resume request for one is ignored rather than running it twice.
	 */
	viaServer?: boolean;
	/** The session that answered, when it is an app's: it replaces the one the ask was made in. */
	sessionId?: string;
	extraServers?: McpServerConfig[];
	signal?: AbortSignal;
	/** The approving person's token, from the request this resume runs inside. Absent for a sweeper. */
	token?: string;
}): Promise<{
	resumed: boolean;
	reason?: string;
	updates: MessageUpdate[];
	/** The tool asked something else; the run ends again until that is answered too. */
	parkedAgain?: boolean;
	/**
	 * Tools just granted "for the conversation" during this call. The caller's
	 * in-memory `conv` was read before this ran, so a turn that keeps going
	 * (another round, in the same `runMcpFlow` continuation) needs these
	 * folded into `conv.approvedTools` itself — the database write alone only
	 * helps the *next* fresh read of the conversation.
	 */
	grantedTools?: string[];
}> {
	const taken = await takeResumableElicitation(conversationId, elicitationId);
	const pending = taken?.row.pending;
	if (!taken || !pending) {
		return { resumed: false, reason: "no answered prompt to resume", updates: [] };
	}
	const { inputResponses } = taken;
	if (pending.kind === "tool-approval" && !viaServer) {
		return { resumed: false, reason: "a tool approval is applied by the server", updates: [] };
	}

	// Nothing emitted this while the run was over, so the transcript still shows an open
	// form. Settling it here is what lets a reloaded page render the answer instead.
	const settled: MessageUpdate = {
		type: MessageUpdateType.Elicitation,
		subtype: MessageElicitationUpdateType.Resolved,
		elicitationId,
		action: taken.row.action ?? "cancel",
		resolution: "user",
		...(taken.row.content ? { content: taken.row.content } : {}),
	};

	// The model's own question: the answer is the result, so there is nothing to re-issue.
	if (pending.kind === "ask") {
		return {
			resumed: true,
			updates: [
				settled,
				{
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Result,
					uuid: pending.toolUuid,
					result: {
						status: ToolResultStatus.Success,
						call: { name: ASK_USER_QUESTION_TOOL_NAME, parameters: {} },
						outputs: [
							{
								text: answerToToolResult(
									taken.row.request,
									taken.row.action ?? "cancel",
									taken.row.content
								),
							},
						],
						display: true,
						external: false,
					},
				},
			],
		};
	}

	// The global tool-approval policy (ADR 0075), covering `web_fetch` and every
	// MCP tool: unlike the model's own question above, the answer here is not
	// the result — an accepted prompt re-issues the call itself, so approving
	// costs one click rather than a second model round trip. Several gated
	// calls from the same round queue behind this one rather than being
	// refused outright; each is drained here, one prompt at a time.
	if (pending.kind === "tool-approval") {
		const accepted = taken.row.action === "accept";
		const scope = taken.row.content?.[TOOL_APPROVAL_SCOPE_FIELD];
		const grantedTools: string[] = [];

		// A schedule is confirmed one at a time: no click grants the next.
		if (accepted && scope === TOOL_APPROVAL_CONVERSATION && pending.tool !== SCHEDULE_TOOL_NAME) {
			await collections.conversations.updateOne(
				{ _id: conversationId },
				{ $addToSet: { approvedTools: pending.tool } }
			);
			grantedTools.push(pending.tool);
		}

		const imageBudget = { made: 0 };
		const updates: MessageUpdate[] = [settled];
		const side: MessageUpdate[] = [];
		// A helper's call is not run here: the answer is recorded on the paused run, which carries on
		// when the turn resumes (ADR 0147). The parent's call has no result until it finishes.
		if (pending.subAgent) await decideSubAgentRun(pending.subAgent.runId, accepted);
		else
			updates.push(
				accepted
					? await runApprovedCall(
							pending,
							pending.toolUuid,
							extraServers,
							signal,
							token,
							{
								conversationId,
								userId: pending.userId,
								messageId: pending.messageId,
								imageBudget,
								sessionId: sessionId ?? pending.sessionId,
							},
							side
						)
					: toolApprovalDenied(pending.toolUuid, pending.tool)
			);
		updates.push(...side);

		// Grants made just now: a later queue entry for the SAME tool must see
		// this click's grant without asking again, even though the database
		// write above is what makes it stick for calls after this turn.
		const grantedNow = new Set(grantedTools);

		let queue: PendingToolApprovalCall["queue"] = pending.queue;
		while (queue.length > 0) {
			// Stopped while a call ran: the rest neither runs nor asks.
			if (signal?.aborted) break;
			const [next, ...rest] = queue;
			if (next.subAgent && grantedNow.has(next.tool)) {
				// A helper's call the click just covered: it runs when its run carries on.
				await decideSubAgentRun(next.subAgent.runId, true);
				queue = rest;
				continue;
			}
			if (grantedNow.has(next.tool)) {
				const queuedSide: MessageUpdate[] = [];
				updates.push(
					await runApprovedCall(
						next,
						next.toolUuid,
						extraServers,
						signal,
						token,
						{
							conversationId,
							userId: pending.userId,
							messageId: pending.messageId,
							imageBudget,
							sessionId: sessionId ?? pending.sessionId,
						},
						queuedSide
					),
					...queuedSide
				);
				queue = rest;
				continue;
			}

			const opened = await openToolApprovalPrompt({
				sink: {
					conversationId,
					...(generationId ? { generationId } : {}),
					emit: (u) => updates.push(u),
				},
				toolUuid: next.toolUuid,
				toolCallId: next.toolCallId,
				messageId: pending.messageId,
				tool: next.tool,
				args: next.args,
				...(next.mcp ? { mcp: next.mcp } : {}),
				queue: rest,
				...(next.subAgent ? { subAgent: next.subAgent } : {}),
				userId: pending.userId,
				sessionId: sessionId ?? pending.sessionId,
			});
			if (opened.opened) {
				if (next.subAgent && opened.elicitationId) {
					await noteOpenAsk(next.subAgent.runId, opened.elicitationId);
				}
				return { resumed: true, updates, parkedAgain: true, grantedTools };
			}
			// Could not be shown: deny rather than lose the call silently, and
			// keep draining the rest of the queue instead of abandoning it.
			logger.warn(
				{ tool: next.tool, reason: opened.reason },
				"[tool-approval] could not open the next queued prompt"
			);
			if (next.subAgent) await decideSubAgentRun(next.subAgent.runId, false);
			else updates.push(toolApprovalDenied(next.toolUuid, next.tool));
			queue = rest;
		}

		return { resumed: true, updates, grantedTools };
	}

	const server = (await serversForResume(extraServers)).find((s) => s.name === pending.server);
	if (!server) return { resumed: false, reason: `unknown server ${pending.server}`, updates: [] };

	const fileRefs = await resolveFileReferences(pending.args, {
		conversationId,
		messageId: pending.messageId,
	});
	if (!fileRefs.ok) {
		return {
			resumed: true,
			updates: [
				{
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: pending.toolUuid,
					message: fileRefs.error,
				},
			],
		};
	}

	let update: MessageUpdate;
	let filesUpdate: MessageUpdate | undefined;
	const ownerKey = (
		await collections.conversations.findOne({ _id: conversationId }, { projection: { userId: 1 } })
	)?.userId;
	// The tools below keep their per-user state by Cerea user id, not by the person key.
	const ownerUserId = ownerKey ? ((await userIdOfOwner(ownerKey)) ?? undefined) : undefined;
	try {
		const raw = await callMcpTool(server, pending.tool, fileRefs.args, {
			signal,
			timeoutMs: getMcpToolTimeoutMs(),
			resume: {
				inputResponses,
				...(pending.requestState !== undefined ? { requestState: pending.requestState } : {}),
			},
		});
		// Files the tool returned are stored and leave the result as notes (see resultFiles.ts).
		const saved = raw.inputRequired
			? undefined
			: await saveResultFiles(raw, {
					conversationId,
					userId: ownerUserId,
					messageId: pending.messageId,
					tool: pending.tool,
					args: pending.args,
				});
		const response = saved
			? { ...raw, text: saved.text, structured: saved.structured, content: saved.content }
			: raw;
		if (saved?.refs.length) {
			filesUpdate = {
				type: MessageUpdateType.CodeExecution,
				subtype: MessageCodeExecutionUpdateType.Outputs,
				runKey: `${pending.tool}:${randomUUID()}`,
				files: saved.refs,
			};
		}

		// A tool can ask more than once. Park again on the same call rather than handing
		// the model a round that never finished.
		if (response.inputRequired) {
			const collected: MessageUpdate[] = [];
			const opened = await openDurableElicitation({
				sink: {
					conversationId,
					...(generationId ? { generationId } : {}),
					emit: (u) => collected.push(u),
				},
				server: pending.server,
				toolUuid: pending.toolUuid,
				pending: {
					tool: pending.tool,
					args: pending.args,
					messageId: pending.messageId,
					toolCallId: pending.toolCallId,
					toolUuid: pending.toolUuid,
				},
				inputRequired: response.inputRequired,
			});
			if (opened.opened) {
				return { resumed: true, updates: [settled, ...collected], parkedAgain: true };
			}
			return {
				resumed: false,
				reason: `could not show the next prompt: ${opened.reason}`,
				updates: [settled],
			};
		}

		// A tool linked to an MCP App page: read and kept for the card. Never fails the call.
		const app = response.isError
			? undefined
			: await appSnapshotFor({
					server,
					tool: pending.tool,
					conversationId,
					userId: ownerUserId,
					messageId: pending.messageId,
					signal,
				});
		update = response.isError
			? {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: pending.toolUuid,
					message: withFileRefNotes(
						response.text || "The tool reported an error with no message.",
						fileRefs.notes
					),
				}
			: {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Result,
					uuid: pending.toolUuid,
					result: {
						status: ToolResultStatus.Success,
						call: { name: pending.tool, parameters: {} },
						outputs: [
							{
								text: withFileRefNotes(response.text ?? "", fileRefs.notes),
								structured: response.structured,
								content: response.content,
							},
						],
						display: true,
						external: true,
						...(app ? { app } : {}),
					},
				};
	} catch (err) {
		logger.warn({ err, tool: pending.tool }, "[mcp] resumed tool call failed");
		update = {
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Error,
			uuid: pending.toolUuid,
			message: err instanceof Error ? err.message : String(err),
		};
	}

	return { resumed: true, updates: [settled, update, ...(filesUpdate ? [filesUpdate] : [])] };
}
