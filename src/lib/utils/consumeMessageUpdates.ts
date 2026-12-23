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
	/** The number of the last event the message holds as it is given (`eventNumber`). */
	eventNumber?: number;
	/**
	 * Fired as what is drawn changes, with the number to stop at so that none of it is cut: that of
	 * the last event any of it came from. Undefined while some of it has no number yet.
	 */
	onDrawn?: (eventNumber: number | undefined) => void;
	/**
	 * After a Stop: text still buffered is not drawn. The reply is cut to what was on screen, so
	 * drawing it now would show text that the next load takes away again.
	 */
	discardBuffered?: () => boolean;
}

/**
 * The records of the text for a text replaced from `from` on, `length` long now. Each keeps its
 * place among the cards: those past `from` become markers, read from the content, and only what
 * is longer than they cover together goes at the end.
 */
function replacedStreams(updates: MessageUpdate[], from: number, length: number): MessageUpdate[] {
	let covered = 0;
	const kept = updates.flatMap((update): MessageUpdate[] => {
		if (update.type !== MessageUpdateType.Stream) return [update];
		const size = update.token ? update.token.length : (update.len ?? 0);
		const start = covered;
		const fits = Math.min(size, Math.max(0, length - start));
		covered += fits;
		if (start + size <= from && fits === size) return [update];
		return fits ? [{ ...update, token: "", len: fits }] : [];
	});
	const surplus = length - covered;
	if (surplus <= 0) return kept;
	const last = kept.at(-1);
	if (last?.type !== MessageUpdateType.Stream) {
		return [...kept, { type: MessageUpdateType.Stream, token: "", len: surplus }];
	}
	const size = last.token ? last.token.length : (last.len ?? 0);
	return [...kept.slice(0, -1), { ...last, token: "", len: size + surplus }];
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
	/** Where the content is cut before what is buffered goes on it. */
	let cutAt: number | undefined;
	let drawn = ctx.eventNumber;
	/** Some of what is drawn is from an event whose number has not arrived. */
	let unnumbered = false;
	/** The number of the last token buffered. */
	let buffered: number | undefined;
	const draws = (eventNumber: number | undefined) => {
		unnumbered = eventNumber === undefined;
		drawn = eventNumber ?? drawn;
		ctx.onDrawn?.(unnumbered ? undefined : drawn);
	};

	const flushBuffer = (currentTime: Date) => {
		if (ctx.discardBuffered?.()) return;
		if (buffer.length === 0 && !updatesDirty && cutAt === undefined) return;
		if (buffer.length > 0 || cutAt !== undefined) {
			// In one assignment: a replaced text is never seen cut and not yet written again.
			message.content =
				(cutAt === undefined ? message.content : message.content.slice(0, cutAt)) + buffer;
			buffer = "";
			cutAt = undefined;
			lastUpdateTime = currentTime;
			draws(buffered);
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

		const { eventNumber } = update;
		delete update.eventNumber;

		// Remove null padding added server-side (see the keylogging note there).
		let replaced = false;
		if (update.type === MessageUpdateType.Stream) {
			update.token = update.token.replaceAll("\0", "");
			// Text already shown changed. The cut, the token and the records are applied together.
			if (update.replaceFrom !== undefined) {
				flushBuffer(new Date());
				replaced = true;
				cutAt = update.replaceFrom;
				const length = Math.min(cutAt, message.content.length) + update.token.length;
				updatesBuffer = replacedStreams(updatesBuffer, cutAt, length);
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
			if (replaced) {
				// Its records are already in place.
			} else if (update.type === MessageUpdateType.Stream) {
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
			// A number covers all that was drawn before it.
			if (eventNumber !== undefined && unnumbered) draws(eventNumber);
		}

		if (update.type === MessageUpdateType.Stream) {
			buffer += update.token;
			buffered = eventNumber;
			if (replaced) {
				flushBuffer(currentTime);
			} else if (ctx.streamingMode === "smooth") {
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
