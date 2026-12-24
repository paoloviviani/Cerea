/**
 * Automatic compaction of long chats (ADR 0171, docs/dev/chat-compaction.md): before a turn's
 * request is built, decide whether the oldest messages are to be summarised, make and store the
 * summary, and say so in the answer. `prepareMessagesWithFiles` applies it.
 */
import type { TextGenerationContext } from "../types";
import type { EndpointMessage } from "#lib/server/endpoints/endpoints.ts";
import type { Message, MessageFile } from "#lib/types/Message.ts";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import { MOUNT_ROOT } from "#lib/utils/execution/protocol.ts";
import { AbortedGenerations } from "#lib/server/abortedGenerations.ts";
import { executionBackend } from "#lib/server/codeExecution/backend.ts";
import { saveCompaction } from "#lib/server/conversation/messageStore.ts";
import { mountNamesFor, stagedMountNames } from "#lib/server/endpoints/preprocessMessages.ts";
import { compactionPercent } from "#lib/server/compactionPercent.ts";
import { logger } from "#lib/server/logger.ts";
import { artifactsEnabledForTurn } from "../artifacts";
import {
	buildCurrentArtifactsBlock,
	stubArtifactHistory,
	tailBudgetChars,
} from "../artifactHistory";
import {
	chooseCut,
	compactionBoundary,
	failedRecently,
	measure,
	usableTokens,
	weightedLength,
} from "./decide";
import { summarize } from "./summarize";

/** How often the user's Stop is looked for while the summary is being written. */
const STOP_POLL_MS = 250;

/** A file that brings pictures: tools name them by number ("image_1", see `mcp/fileRefs.ts`). */
const bringsPictures = (file: MessageFile) => file.mime.startsWith("image/") || !!file.pageImages;

/**
 * The stored messages without the files of those a summary already covers, so their bytes are not
 * loaded every turn. Pictures stay: they are not sent to the model again, but its tools can still
 * use them, under the numbers they have. Sandbox names are decided from the whole conversation.
 */
export function withoutCoveredFiles(messages: Message[]): Message[] {
	const boundary = compactionBoundary(messages);
	if (boundary === -1) return messages;
	return messages.map((message, index) =>
		index <= boundary && message.files?.length
			? { ...message, files: message.files.filter(bringsPictures) }
			: message
	);
}

/** The files attached in `covered`, as the summary lists them. */
export async function attachedFiles(
	ctx: TextGenerationContext,
	covered: Message[],
	earlier: string[]
): Promise<string[]> {
	const files = covered.flatMap((message) =>
		message.from === "user" ? (message.files ?? []) : []
	);
	const mounts = !files.length
		? new Map<string, { name: string }>()
		: executionBackend(ctx.clientAbilities).kind === "server"
			? await stagedMountNames(ctx.conv._id, ctx.messageId, ctx.conv.messages)
			: await mountNamesFor(ctx.conv.messages, ctx.conv._id);
	const listed = files.map((file) => {
		const mount = file.type === "hash" ? mounts.get(file.value) : undefined;
		return mount ? `${file.name} (sandbox: ${MOUNT_ROOT}/${mount.name})` : file.name;
	});
	return [...new Set([...earlier, ...listed])];
}

export interface CompactionResult {
	messages: EndpointMessage[];
	/** The provider measured the history under the threshold: it is replayed without flattening. */
	historyFits: boolean;
	/** The user stopped the turn (or its time ran out) while the summary was being written. */
	stopped: boolean;
}

export async function* compactHistory(
	ctx: TextGenerationContext,
	/** The preprocessed branch. */
	messages: EndpointMessage[],
	/** The branch as stored. */
	stored: Message[],
	preprompt: string | undefined
): AsyncGenerator<MessageUpdate, CompactionResult, undefined> {
	const unchanged = { messages, historyFits: false, stopped: false };
	const window = ctx.model.contextLength;
	// The legacy `completions` API builds its prompt without `prepareMessagesWithFiles`, which is
	// where a summary is applied.
	const legacy = ctx.model.endpoints?.[0];
	if (!window || (legacy?.type === "openai" && legacy.completion === "completions")) {
		return unchanged;
	}

	const parameters = (ctx.model.parameters ?? {}) as Record<string, unknown>;
	const maxOutput = (parameters.max_tokens ??
		parameters.max_new_tokens ??
		parameters.max_completion_tokens) as number | undefined;
	const threshold = usableTokens(window, maxOutput, compactionPercent());

	let stubbed = messages;
	let extraChars = 0;
	if (
		artifactsEnabledForTurn({
			artifactsOverride: ctx.artifactsOverride,
			supportsArtifacts: ctx.model.supportsArtifacts,
			supportsTools: ctx.model.supportsTools,
		})
	) {
		const options = {
			mode: "tool" as const,
			pruned: new Set(ctx.conv.prunedArtifactVersions ?? []),
		};
		const result = stubArtifactHistory(messages, options);
		stubbed = result.messages;
		extraChars = weightedLength(
			buildCurrentArtifactsBlock(result.registry, messages, {
				...options,
				budgetChars: tailBudgetChars(window),
			}) ?? ""
		);
	}

	// The same choice as runMcpFlow and the endpoint make for the request itself.
	const echoReasoning = ctx.reasoningOverride ?? ctx.model.preservesReasoning !== false;
	const size = measure(stubbed, {
		prepromptChars: weightedLength(preprompt ?? ""),
		extraChars,
		echoReasoning,
	});
	if (size.tokens < threshold) return { ...unchanged, historyFits: size.measured };
	const cut = chooseCut(stubbed, threshold, echoReasoning);
	if (cut === -1 || failedRecently(stored)) return unchanged;
	const cutId = (messages[cut] as Message).id;

	yield { type: MessageUpdateType.Compaction, status: "running" };

	const signal = ctx.abortController.signal;
	const poll = setInterval(() => {
		const at = AbortedGenerations.getInstance().getAbortTime(ctx.conv._id.toString());
		if (at && at > ctx.promptedAt && !signal.aborted) ctx.abortController.abort();
	}, STOP_POLL_MS);
	try {
		const boundary = compactionBoundary(stubbed);
		const previous = boundary === -1 ? undefined : stubbed[boundary].compaction;
		const at = Date.now();
		const text = await summarize({
			messages: stubbed.slice(boundary + 1, cut + 1),
			previousSummary: previous?.summary,
			window,
			maxOutput,
			endpoint: ctx.endpoint,
			conversationId: ctx.conv._id,
			messageId: ctx.messageId,
			locals: ctx.locals,
			signal,
		});
		const covered = stored.slice(boundary + 1, stored.findIndex((m) => m.id === cutId) + 1);
		const files = await attachedFiles(ctx, covered, previous?.files ?? []);
		const compaction = {
			summary: files.length
				? `${text}\n\nFiles attached in the covered messages: ${files.join("; ")}`
				: text,
			at,
			...(files.length ? { files } : {}),
		};
		if (!(await saveCompaction(ctx.conv._id, cutId, compaction))) {
			throw new Error("the message is gone");
		}
		yield {
			type: MessageUpdateType.Compaction,
			status: "done",
			summary: compaction.summary,
		};
		return {
			messages: messages.map((message, i) => (i === cut ? { ...message, compaction } : message)),
			historyFits: false,
			stopped: false,
		};
	} catch (err) {
		yield { type: MessageUpdateType.Compaction, status: "failed" };
		if (signal.aborted) return { ...unchanged, stopped: true };
		// The error's text may quote the request, so only what names the failure is logged.
		logger.warn(
			{
				conversationId: ctx.conv._id.toString(),
				error: (err as Error)?.name,
				status: (err as { status?: number })?.status,
			},
			"[compaction] the summary failed; the turn goes on without it"
		);
		return unchanged;
	} finally {
		clearInterval(poll);
	}
}
