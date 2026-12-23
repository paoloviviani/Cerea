import {
	MessageUpdateStatus,
	MessageUpdateType,
	type MessagePlanUpdate,
	type MessageStatusUpdate,
	type MessageTurnStateUpdate,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";
import type { StreamingMode } from "#lib/types/Settings.ts";
import { mergeFinalAnswerContent } from "./mergeFinalAnswer";

export interface ConsumeContext {
	streamingMode: StreamingMode;
	/** In raw mode, how long content may buffer before a flush (ms). */
	maxUpdateTime: number;
	isAborted: () => boolean;
	onAbort: () => void;
	/** Fired on every stream token; the caller uses it to clear its `pending` flag once. */
	onStreamStart: () => void;
	onTitle: (title: string) => void;
	onError: (update: MessageStatusUpdate) => void;
	/** Fired on every plan snapshot, so mode UI can track progress outside the message. */
	onPlan?: (update: MessagePlanUpdate) => void;
	/** Fired on every budget ledger change, so the strip's balance tracks the run live. */
	/** Fired on every turn lifecycle transition; the caller notes serverNow for clock skew. */
	onTurnState?: (update: MessageTurnStateUpdate) => void;
}

/** The updates with their records of the text cut back to its first `length` characters. */
function streamsUpTo(updates: MessageUpdate[], length: number): MessageUpdate[] {
	let left = length;
	return updates.flatMap((update): MessageUpdate[] => {
		if (update.type !== MessageUpdateType.Stream) return [update];
		const size = update.token ? update.token.length : (update.len ?? 0);
		const kept = Math.min(size, left);
		left -= kept;
		if (kept === size) return [update];
		if (kept === 0) return [];
		return [
			update.token ? { ...update, token: update.token.slice(0, kept) } : { ...update, len: kept },
		];
	});
}

/**
 * Apply a stream of MessageUpdates to the reactive $state `message` the UI renders.
 * Shared by the two ways updates arrive — the POST that starts a run and the reattach
 * stream that resumes one — so both render identically from one copy of the rules.
 */
export async function consumeMessageUpdates(
	iterator: AsyncGenerator<MessageUpdate>,
	message: Message,
	ctx: ConsumeContext
): Promise<void> {
	let buffer = "";
	let lastUpdateTime = new Date();
	let frameFlushScheduled = false;

	// Local authoritative copy of message.updates during streaming. Assigning the
	// reactive field on every chunk re-triggers the full markdown derivation; buffer
	// here and flush on the same cadence as content. Readers below must use the
	// buffer, not message.updates, or they see stale data between flushes.
	let updatesBuffer: MessageUpdate[] = message.updates ?? [];
	let updatesDirty = false;

	const flushBuffer = (currentTime: Date) => {
		if (buffer.length === 0 && !updatesDirty) return;
		if (buffer.length > 0) {
			message.content += buffer;
			buffer = "";
			lastUpdateTime = currentTime;
		}
		if (updatesDirty) {
			message.updates = updatesBuffer;
			updatesDirty = false;
		}
	};

	const scheduleFrameFlush = () => {
		if (frameFlushScheduled) return;
		frameFlushScheduled = true;
		const flush = () => {
			frameFlushScheduled = false;
			flushBuffer(new Date());
		};
		if (typeof requestAnimationFrame === "function") {
			requestAnimationFrame(flush);
		} else {
			setTimeout(flush, 0);
		}
	};

	for await (const update of iterator) {
		if (ctx.isAborted()) {
			// Commit anything still buffered: the navigation-abort path skips the
			// post-stream refresh, so a dropped buffer would be lost from the UI.
			flushBuffer(new Date());
			ctx.onAbort();
			return;
		}

		// Remove null padding added server-side (see the keylogging note there).
		if (update.type === MessageUpdateType.Stream) {
			update.token = update.token.replaceAll("\0", "");
			// Text already shown changed: cut it back, then take the token as any other.
			if (update.replaceFrom !== undefined) {
				flushBuffer(new Date());
				message.content = message.content.slice(0, update.replaceFrom);
				updatesBuffer = streamsUpTo(updatesBuffer, update.replaceFrom);
				updatesDirty = true;
				delete update.replaceFrom;
			}
		}

		// Numbers for the info dot: kept on the message, never in its update log,
		// so they cannot make the rendered turn rebuild (an open approval card
		// would close under the user's finger).
		if (update.type === MessageUpdateType.TurnStats) {
			message.stats = update.stats;
			continue;
		}

		const isKeepAlive =
			update.type === MessageUpdateType.Status && update.status === MessageUpdateStatus.KeepAlive;

		if (!isKeepAlive) {
			// A call's arguments are complete once it is announced: its progress line is over.
			if (
				(update.type === MessageUpdateType.Tool || update.type === MessageUpdateType.FinalAnswer) &&
				updatesBuffer.some((u) => u.type === MessageUpdateType.ToolDraft)
			) {
				updatesBuffer = updatesBuffer.filter((u) => u.type !== MessageUpdateType.ToolDraft);
			}
			if (update.type === MessageUpdateType.Stream) {
				const lastUpdate = updatesBuffer.at(-1);
				if (lastUpdate?.type === MessageUpdateType.Stream) {
					// Persisted streams use empty-token length markers whose spans are
					// read from message.content. Keep that representation when live text
					// resumes, or replacing the marker with a token makes the renderer
					// drop the marker's original span at the reattach boundary.
					const merged =
						lastUpdate.token === "" && lastUpdate.len !== undefined
							? {
									...lastUpdate,
									len: lastUpdate.len + update.token.length,
								}
							: {
									...lastUpdate,
									token: lastUpdate.token + update.token,
								};
					// Fresh objects/arrays so the UI reacts to merged tokens or lengths.
					updatesBuffer = [...updatesBuffer.slice(0, -1), merged];
				} else {
					updatesBuffer = [...updatesBuffer, update];
				}
			} else if (update.type === MessageUpdateType.ToolDraft) {
				// Progress line of a call being written: the latest per call stands.
				const prev = updatesBuffer.findIndex(
					(u) => u.type === MessageUpdateType.ToolDraft && u.toolCallId === update.toolCallId
				);
				if (prev !== -1)
					updatesBuffer = [
						...updatesBuffer.slice(0, prev),
						update,
						...updatesBuffer.slice(prev + 1),
					];
				else updatesBuffer = [...updatesBuffer, update];
			} else if (update.type === MessageUpdateType.ArtifactDraft) {
				// Ephemeral preview: newer drafts replace older ones from the same
				// call, and nothing is added to the content buffer — the executed
				// call's canonical block arrives separately as Stream tokens.
				const prev = updatesBuffer.findIndex(
					(u) => u.type === MessageUpdateType.ArtifactDraft && u.toolCallId === update.toolCallId
				);
				if (prev !== -1)
					updatesBuffer = [
						...updatesBuffer.slice(0, prev),
						update,
						...updatesBuffer.slice(prev + 1),
					];
				else updatesBuffer = [...updatesBuffer, update];
			} else if (update.type === MessageUpdateType.Compaction) {
				// Same rule as the stored message (applyUpdateToMessage).
				const prev = updatesBuffer.findIndex((u) => u.type === MessageUpdateType.Compaction);
				if (prev !== -1)
					updatesBuffer = [
						...updatesBuffer.slice(0, prev),
						update,
						...updatesBuffer.slice(prev + 1),
					];
				else updatesBuffer = [...updatesBuffer, update];
			} else if (
				update.type === MessageUpdateType.SubAgent ||
				update.type === MessageUpdateType.Browse
			) {
				// Same rule as the stored message (applyUpdateToMessage): a
				// sub-agent's later state replaces its earlier one in place.
				const prev = updatesBuffer.findIndex(
					(u) => u.type === update.type && "uuid" in u && u.uuid === update.uuid
				);
				if (prev !== -1)
					updatesBuffer = [
						...updatesBuffer.slice(0, prev),
						update,
						...updatesBuffer.slice(prev + 1),
					];
				else updatesBuffer = [...updatesBuffer, update];
			} else {
				updatesBuffer = [...updatesBuffer, update];
			}
			updatesDirty = true;
		}

		const currentTime = new Date();

		// A non-stream update flushes buffered tokens so the UI doesn't appear to cut
		// mid-sentence while tools run or the final answer arrives.
		if (update.type !== MessageUpdateType.Stream) {
			flushBuffer(currentTime);
		}

		if (update.type === MessageUpdateType.Stream) {
			buffer += update.token;
			if (ctx.streamingMode === "smooth") {
				scheduleFrameFlush();
			} else if (currentTime.getTime() - lastUpdateTime.getTime() > ctx.maxUpdateTime) {
				flushBuffer(currentTime);
			}
			ctx.onStreamStart();
		} else if (update.type === MessageUpdateType.FinalAnswer) {
			message.content = mergeFinalAnswerContent({
				existing: message.content,
				finalText: update.text ?? "",
				hadTools: updatesBuffer.some((u) => u.type === MessageUpdateType.Tool),
				isInterrupted: update.interrupted === true,
			});
		} else if (
			update.type === MessageUpdateType.Status &&
			update.status === MessageUpdateStatus.Error
		) {
			ctx.onError(update);
		} else if (update.type === MessageUpdateType.Title) {
			ctx.onTitle(update.title);
		} else if (update.type === MessageUpdateType.File) {
			message.files = [
				...(message.files ?? []),
				{ type: "hash", value: update.sha, mime: update.mime, name: update.name },
			];
		} else if (update.type === MessageUpdateType.RouterMetadata) {
			message.routerMetadata = { route: update.route, model: update.model };
		} else if (update.type === MessageUpdateType.Plan) {
			ctx.onPlan?.(update);
		} else if (update.type === MessageUpdateType.TurnState) {
			ctx.onTurnState?.(update);
		}
	}

	flushBuffer(new Date());
}
