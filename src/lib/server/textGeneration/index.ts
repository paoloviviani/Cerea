import { withArtifactEdits } from "#lib/server/artifactEdits/rows.ts";
import { preprocessMessages } from "../endpoints/preprocessMessages";

import { generateTitleForConversation } from "./title";
import {
	type MessageUpdate,
	MessageUpdateType,
	MessageUpdateStatus,
} from "#lib/types/MessageUpdate.ts";
import { generate } from "./generate";
import { withholdRefusedImages } from "#lib/server/files/withholdRefusedImages.ts";
import { runMcpFlow } from "./mcp/runMcpFlow";
import { mergeAsyncGenerators } from "#lib/utils/mergeAsyncGenerators.ts";
import type { TextGenerationContext } from "./types";
import { logger } from "#lib/server/logger.ts";
import { modelReadsImages } from "./utils/modelReadsImages";
import { wholePairs } from "./utils/wholePairs";
import { resolvePreprompt } from "./preprompt";
import { webSearchNoticeFor } from "./webSearchNotice";
import { toolsUnavailableNote } from "./toolsUnavailableNotice";
import { locationLine } from "#lib/utils/location.ts";
import { collections } from "#lib/server/database.ts";
import { projectContextParts } from "#lib/server/projects.ts";
import { userPromptsFor } from "./userPrompts";
import { compactHistory, withoutCoveredFiles } from "./compaction";
import { adminInstructionsBlock } from "#lib/server/adminInstructions.ts";
import { executionBackend } from "#lib/server/codeExecution/backend.ts";
import { releaseTurnLock } from "#lib/server/documents/live/turnLock.ts";
import { pendingPdfEditsNote } from "#lib/server/pdfEditor/save.ts";
import { appEditsTurn, pendingAppEditsNote } from "#lib/server/files/appEditNews.ts";
import { findSettings } from "#lib/server/settingsStore.ts";

/** Updates that mean the user has already been shown something for this turn. */
function isVisibleWork(update: MessageUpdate): boolean {
	return (
		update.type === MessageUpdateType.Stream ||
		update.type === MessageUpdateType.Tool ||
		update.type === MessageUpdateType.Reasoning ||
		update.type === MessageUpdateType.FinalAnswer
	);
}

async function* keepAlive(done: AbortSignal): AsyncGenerator<MessageUpdate, undefined, undefined> {
	while (!done.aborted) {
		yield {
			type: MessageUpdateType.Status,
			status: MessageUpdateStatus.KeepAlive,
		};
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

export async function* textGeneration(ctx: TextGenerationContext) {
	const done = new AbortController();

	// Resolves when the turn's generation has ended: a title that had to fall
	// back is retried then, with the start of the reply to read.
	let replyDone!: () => void;
	const afterReply = new Promise<void>((resolve) => (replyDone = resolve));
	const titleGen = generateTitleForConversation(ctx.conv, ctx.locals, { afterReply });
	const textGen = (async function* () {
		try {
			yield* textGenerationWithoutTitle(ctx, done);
		} catch (err) {
			// A privacy refusal of a request with pictures: withhold them, so no
			// later turn can mount them in the sandbox. The error still propagates.
			await withholdRefusedImages(
				ctx.conv._id,
				ctx.messages,
				err,
				modelReadsImages(ctx.model, ctx.forceMultimodal)
			);
			throw err;
		} finally {
			replyDone();
		}
	})();
	const keepAliveGen = keepAlive(done.signal);

	// keep alive until textGen is done

	try {
		yield* wholePairs(mergeAsyncGenerators([titleGen, textGen, keepAliveGen]));
	} finally {
		// The turn is over, however it ended: a file the assistant had locked out of the user's
		// editors is theirs again (ADR 0135). A stopped turn also releases it from its abort signal.
		if (ctx.messageId) await releaseTurnLock(ctx.conv._id, ctx.messageId);
	}
}

/** The turn's message, where its code runs in a server sandbox. */
function serverSandboxOf(ctx: TextGenerationContext) {
	return executionBackend(ctx.clientAbilities).kind === "server"
		? { messageId: ctx.messageId }
		: undefined;
}

/**
 * Carry on the helpers (sub-agents) of a parked turn that paused on an approval and now have the
 * person's answer (ADR 0147), and stop there: no model round. The caller then runs the turn
 * normally if none of them asked again. The helpers need the turn's request plumbing, which only
 * the tool flow builds, so this runs it as far as that and no further.
 */
export async function* resumeSubAgents(
	ctx: TextGenerationContext
): AsyncGenerator<MessageUpdate, void, undefined> {
	const messages = await withArtifactEdits(ctx.conv._id, ctx.messages);
	const processed = await preprocessMessages(
		withoutCoveredFiles(messages),
		ctx.conv._id,
		modelReadsImages(ctx.model, ctx.forceMultimodal),
		ctx.conv.messages,
		ctx.model.contextLength,
		serverSandboxOf(ctx)
	);
	yield* runMcpFlow({
		model: ctx.model,
		conv: ctx.conv,
		messages: processed,
		forceMultimodal: ctx.forceMultimodal,
		forceTools: ctx.forceTools,
		reasoningEffort: ctx.reasoningEffort,
		reasoningOverride: ctx.reasoningOverride,
		artifactsOverride: ctx.artifactsOverride,
		locals: ctx.locals,
		clientAbilities: ctx.clientAbilities,
		abortSignal: ctx.abortController.signal,
		abortController: ctx.abortController,
		subAgentTime: ctx.subAgentTime,
		promptedAt: ctx.promptedAt,
		generationId: ctx.generationId,
		messageId: ctx.messageId,
		resumeSubAgentsOnly: true,
		reviewMessages: messages,
	});
}

async function* textGenerationWithoutTitle(
	ctx: TextGenerationContext,
	done: AbortController
): AsyncGenerator<MessageUpdate, undefined, undefined> {
	yield {
		type: MessageUpdateType.Status,
		status: MessageUpdateStatus.Started,
	};

	const { conv } = ctx;
	const convId = conv._id;
	// The user's hand edits of artifacts are versions the model's history must show.
	const messages = await withArtifactEdits(convId, ctx.messages);

	// Skills (Phase 1, ADR 0072): stage-1 frontmatter rides every turn and
	// `@name` mentions in the latest user message load bodies up front; the
	// model loads further bodies mid-turn itself, through `load_skill`.
	// Retrieval never fails a turn, like project context below: a store
	// that cannot be read contributes no skills, not no answer.
	let skillsPreprompt: string | undefined;
	try {
		const { assembleSkillsContext } = await import("#lib/server/skills/prompt.ts");
		const skillsUserId = ctx.locals?.user?._id;
		const lastUserMessage = [...messages].reverse().find((message) => message.from === "user");
		skillsPreprompt = (await assembleSkillsContext(skillsUserId, lastUserMessage?.content ?? ""))
			.preprompt;
	} catch (err) {
		logger.warn({ err: String(err) }, "[skills] skill context failed; continuing without it");
	}

	// The person's own prompts for this chat turn. Read here, from the
	// conversation's owner, rather than passed in: this function is the chat
	// pipeline (the /code panel and title generation never reach it), and the
	// parked-turn sweepers resume through it with no request to carry them.
	const { globalPrompt, customModelPrompt, locationMode, locationPlace } =
		await userPromptsFor(conv);
	// Opt-in location: one line, only while the setting is on, and the device
	// reading only when the setting is "device". Never stored on a message.
	const sharedLocation = locationLine({
		mode: locationMode,
		place: locationPlace,
		device: ctx.locals?.location,
		timezone: ctx.locals?.timezone,
	});

	const adminBlock = adminInstructionsBlock();
	let preprompt = resolvePreprompt({
		// The administrator's text for every chat: first in the prompt, stable
		// between turns, so it stays in the cached prefix.
		adminInstructions: adminBlock,
		conversationPreprompt: conv.preprompt,
		globalPrompt,
		customModelPrompt,
		locationLine: sharedLocation,
		artifactsOverride: ctx.artifactsOverride,
		supportsArtifacts: ctx.model.supportsArtifacts,
		supportsTools: ctx.model.supportsTools,
		forceTools: ctx.forceTools,
		artifactsMode: ctx.model.artifactsMode,
		timezone: ctx.locals?.timezone,
		skillsPreprompt,
		// A scheduled run has nobody's browser: it can run code only on a backend that
		// needs no page (a server sandbox).
		executionAvailable:
			ctx.locals?.scheduledRun === undefined ||
			executionBackend(ctx.clientAbilities).supportsUnattended,
		clientAbilities: ctx.clientAbilities,
	});

	// Web search the model cannot use (no tools) or the user has not switched on: one line,
	// so it explains that instead of claiming it has no web access.
	const searchNotice = await webSearchNoticeFor(ctx, conv);
	if (searchNotice) preprompt = preprompt ? `${preprompt}\n\n${searchNotice}` : searchNotice;

	// Standing facts about this person, carried in from earlier conversations
	// (see `#lib/types/Memory.ts`). Appended after `resolvePreprompt` for the
	// reason the project block below is, and *before* it: the conversation's
	// own prompt keeps precedence over both, and a fact about the person is
	// more general than passages retrieved for this one question, so it reads
	// in the order a person would write it.
	//
	// Gated twice, exactly like the `remember`/`forget` tools: the operator's
	// deployment flag and this person's own opt-in, which defaults off. An
	// anonymous turn has no memory at all — there is nowhere durable to keep
	// a fact without a user. The whole block is a try/catch that logs and
	// continues, the same posture as the skills assembly above and
	// `projectContext` below: a store that cannot be read is a reason for a
	// worse answer, never for none.
	try {
		const memoryUserId = ctx.locals?.user?._id;
		if (memoryUserId) {
			const { memoryEnabled } = await import("#lib/server/memoryEnabled.ts");
			if (memoryEnabled()) {
				const settings = await findSettings({ userId: memoryUserId });
				if (settings?.memoryEnabled === true) {
					const { memoryContext } = await import("#lib/server/memory/service.ts");
					const block = await memoryContext(memoryUserId);
					if (block) preprompt = preprompt ? `${preprompt}\n\n${block}` : block;
				}
			}
		}
	} catch (err) {
		logger.warn({ err: String(err) }, "[memory] memory context failed; continuing without it");
	}

	// A project's context, in its five levels (see `projectContext`: instructions,
	// documents, project memory, then what its knowledge bases and past chats offer
	// for this question) — plus any bases attached to this conversation from the
	// composer. The project's shared notes come through here too, after the
	// personal block above, and on the same member re-check. Appended to the system prompt rather than mixed into
	// `resolvePreprompt`, and the ordering is the point: the conversation's own
	// prompt — the user's own prompts and the deployment model's default —
	// keeps precedence, and the project adds to it.
	//
	// The two sources of bases are additive: the conversation's own bases join
	// the project's candidate pool and never replace it. Retrieval runs with
	// the *reader's* token, so a shared project — or an attached base —
	// retrieves only from stores they can already see. It cannot fail the
	// turn: every error inside is logged and swallowed, because a knowledge
	// base being unavailable is a reason for a worse answer and not for no
	// answer (ADR 0062).
	let turnContext: string | undefined;
	if (conv.projectId || conv.knowledgeBaseIds?.length) {
		const project = conv.projectId
			? ((await collections.projects.findOne({ _id: conv.projectId })) ?? undefined)
			: undefined;
		if (project || conv.knowledgeBaseIds?.length) {
			const lastUser = [...messages].reverse().find((message) => message.from === "user");
			const { standing, retrieved } = await projectContextParts({
				project,
				knowledgeBaseIds: conv.knowledgeBaseIds,
				question: lastUser?.content ?? "",
				token: ctx.locals?.token,
				locals: ctx.locals,
				conversationId: conv._id,
			});
			// What the project IS (instructions, pinned files, notes) is the same text every turn, so it
			// stays in the system prompt. What was FOUND for this question differs every turn: in the
			// system prompt it would change the cached prefix (system, tools, history) each time, so it
			// goes on the latest user message instead, for the model only.
			if (standing) {
				preprompt = preprompt ? `${preprompt}\n\n${standing}` : standing;
			}
			if (retrieved) turnContext = retrieved;
		}
	}

	ctx.givenTexts?.push(preprompt ?? "", turnContext ?? "");
	/** A note added to the prompt once the tools are known. */
	const given = (note: string | null) => {
		if (note) ctx.givenTexts?.push(note);
		return note;
	};

	// A PDF the user edited in the viewer and no tool has read since (ADR 0168): an attached PDF's
	// text is already in the conversation without the notes, so the turn says there is more. What
	// it says depends on whether this turn has a tool that reads PDFs, so it is asked for once the
	// tools are known.
	const branchIds = new Set(messages.map((message) => message.id));
	const notes = new Map<string | null, Promise<string | null>>();
	const pdfEditsNote = (readWith: string | null) => {
		let note = notes.get(readWith);
		if (!note) {
			note = pendingPdfEditsNote(convId, branchIds, readWith)
				.catch(() => null)
				.then(given);
			notes.set(readWith, note);
		}
		return note;
	};
	// A file the user saved from their own app since the assistant last had its content: likewise
	// said once the turn's tools are known. Asked once per set: saying "no tool" is remembered.
	let appEdits: Promise<string | null> | undefined;
	const appEditsNote = (tools: ReadonlySet<string> | null) =>
		(appEdits ??= appEditsTurn(convId, {
			messageId: ctx.messageId,
			contextLength: ctx.model.contextLength,
			serverSandbox: serverSandboxOf(ctx) !== undefined,
		})
			.then((turn) => pendingAppEditsNote(convId, branchIds, tools, turn))
			.catch(() => null)
			.then(given));
	/** The turn's context for a generation without tools. */
	const withoutTools = async () => {
		const noTools = toolsUnavailableNote({
			toolsEnabled: Boolean(ctx.forceTools ?? ctx.model.supportsTools),
			messages,
		});
		const parts = [turnContext, await pdfEditsNote(null), await appEditsNote(null), noTools];
		return parts.filter(Boolean).join("\n\n") || undefined;
	};

	const preprocessed = await preprocessMessages(
		withoutCoveredFiles(messages),
		convId,
		modelReadsImages(ctx.model, ctx.forceMultimodal),
		conv.messages,
		ctx.model.contextLength,
		serverSandboxOf(ctx)
	);
	// A long chat: its oldest messages may be summarised for the model first (ADR 0171).
	const compacted = yield* compactHistory(ctx, preprocessed, messages, preprompt);
	if (compacted.stopped) {
		done.abort();
		return;
	}
	const processedMessages = compacted.messages;

	let mcpProducedOutput = false;

	// Try MCP tool flow first; fall back to default generation if not selected/available
	try {
		const mcpGen = runMcpFlow({
			model: ctx.model,
			conv,
			messages: processedMessages,
			historyFits: compacted.historyFits,
			forceMultimodal: ctx.forceMultimodal,
			forceTools: ctx.forceTools,
			reasoningEffort: ctx.reasoningEffort,
			reasoningOverride: ctx.reasoningOverride,
			artifactsOverride: ctx.artifactsOverride,
			locals: ctx.locals,
			clientAbilities: ctx.clientAbilities,
			givenTexts: ctx.givenTexts,
			preprompt,
			turnContext,
			pdfEditsNote,
			appEditsNote,
			// Also handed over on its own: the tool contract and connector notices
			// are added ahead of `preprompt` there, and the administrator's block
			// must still be the first thing in the system prompt.
			adminInstructions: adminBlock,
			abortSignal: ctx.abortController.signal,
			abortController: ctx.abortController,
			subAgentTime: ctx.subAgentTime,
			promptedAt: ctx.promptedAt,
			generationId: ctx.generationId,
			messageId: ctx.messageId,
			ip: ctx.ip,
			resumed: ctx.resumed,
			onMadeWay: ctx.onMadeWay,
			// What the user wrote, as stored: the reviewer's view is built from this, not from the
			// preprocessed copy, where a clipboard paste sits ahead of the typed text.
			reviewMessages: messages,
		});

		let step = await mcpGen.next();
		while (!step.done) {
			if (isVisibleWork(step.value)) mcpProducedOutput = true;
			yield step.value;
			step = await mcpGen.next();
		}
		const mcpResult = step.value;
		// `!mcpProducedOutput` is not redundant with the result: runMcpFlow catches its own
		// errors, so a failure could still surface here as "not_applicable" rather than a
		// throw, and re-running would discard whatever the user has already been shown.
		if (mcpResult === "not_applicable" && !mcpProducedOutput) {
			// fallback to normal text generation
			yield* generate({ ...ctx, messages: processedMessages }, preprompt, await withoutTools());
		}
		// Every other result already emitted a final answer; falling back would replace it.
	} catch (err) {
		// Don't fall back on abort errors - user intentionally stopped
		const isAbort =
			ctx.abortController.signal.aborted ||
			(err instanceof Error &&
				(err.name === "AbortError" ||
					err.name === "APIUserAbortError" ||
					err.message.includes("Request was aborted")));
		if (isAbort) {
			// nothing to recover; the partial message is already what the user saw
		} else if (mcpProducedOutput) {
			// Falling back here would discard the tool work and answer as if none of it ran.
			throw err;
		} else {
			// Nothing was shown yet, so a clean tool-free retry is a real recovery.
			yield* generate({ ...ctx, messages: processedMessages }, preprompt, await withoutTools());
		}
	}
	done.abort();
}
