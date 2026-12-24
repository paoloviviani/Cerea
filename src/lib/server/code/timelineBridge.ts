/**
 * The bridge between a paired machine's session and a client following it: both timeline streams
 * go through it (`agents/[id]/stream`, the code panel's, which sends its frames as they are, and
 * `/api/v3/agents/events`, which makes messages of them, `serialize/agentTimeline.ts`).
 *
 * A client holds one stream; the server holds one subscription to the session's
 * live events (`subscribeSessionEvents`,
 * `machines.ts`) plus one `session.sync` call for history. Sequence:
 * subscribe first (buffering), then `session.sync` with the client's
 * `Last-Event-ID` (`<epoch>:<seq>`), emit the sync's answer (a snapshot or a
 * replayed run of envelopes), then drain whatever the subscription buffered
 * during that round trip, filtered to `seq > sync.seq` in the same epoch —
 * the seam a fixed cursor makes safe to filter by identity rather than
 * content.
 *
 * SSE `id` is `<epoch>:<seq>:<newest message the client has>:<reasoning part
 * whose block is open on it, if any>:<revert mark, `reverted.ts`>`, and only a frame that leaves the client
 * whole up to that point carries one: the last frame of
 * each live or replayed envelope, and the `historyDone` that ends the history.
 * `EventSource` keeps the last id it saw, so a connection cut anywhere else
 * resumes from before what it cut. `<epoch>:-1` asks for the snapshot again: it
 * marks a snapshot's first frame, a cut that a replay would repeat, and every
 * point where the client holds a subagent's unanswered card (the child's own
 * events are not replayed). A reconnect is replayed only when that is certain
 * to match a fresh load (`transcriptAtCursor`); otherwise a plain `reset` and
 * the whole snapshot answer it, and the client starts its
 * transcript over. Those also go out mid-stream when the machine
 * restarts, when the sequence skips an event the machine's link dropped, and
 * when a part's text is replaced. When the machine's link is made again the
 * stream is closed, and the client resumes from its cursor. A revert or an undo
 * changes the history without an event (`reverted.ts`): every stream on the
 * session then reads it again, and no cursor from before it is resumed.
 *
 * No per-frame `logger.info` (R6): the old bridge's "trace the SSE bridge"
 * commit left three of them running at token rate, thousands of lines per
 * turn. Only connection-level failures are logged here.
 */

import {
	MachineLink,
	subscribeDeviceConnection,
	subscribeSessionTree,
} from "#lib/server/code/machines.ts";
import {
	foldEnvelopeEvents,
	lastAssistantErrorOf,
	newThinkingState,
	partDiverges,
	seedThinking,
	transcriptAtCursor,
	permissionRequestToUpdate,
	questionRequestedToUpdate,
	withReviewNote,
	snapshotToUpdates,
	userMessageIdsOf,
	commandMarkersOf,
	type ChildContext,
} from "#lib/server/code/machineTimeline.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import {
	OpError,
	type Envelope,
	type PermissionRequest,
	type Question,
	type Transcript,
} from "#lib/types/machineProtocol.ts";
import {
	MessageElicitationUpdateType,
	MessageUpdateType,
	type MessageElicitationRequestUpdate,
} from "#lib/types/MessageUpdate.ts";
import { logger } from "#lib/server/logger.ts";
import type { SseWriter } from "#lib/server/sse.ts";
import {
	isAskHeld,
	onAskReleased,
	onReviewNote,
	reviewNoteFor,
} from "#lib/server/review/wording.ts";
import type { ToolImageUrl } from "#lib/server/code/toolImages.ts";
import { primeRelayCards } from "#lib/server/code/relay/cards.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { findAttachments } from "#lib/server/files/attachmentStore.ts";
import { freshUntil } from "#lib/server/code/stepUp.ts";
import { onReverted, revertMark } from "#lib/server/code/reverted.ts";
import { permissionDigest, questionsDigest } from "#lib/server/code/panel/shownDigest.ts";
import type { MessageFile } from "#lib/types/Message.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";

/** How many newest messages a fresh snapshot asks for (§6 session.sync's
 * `limit`), when the machine advertised history paging: older ones the view
 * fetches page by page as the reader scrolls up. */
export const SNAPSHOT_PAGE_LIMIT = 40;

/** The least time between two resets for the same part: a replacement that
 * keeps coming must not turn the stream into a loop of snapshots. */
const RESET_MIN_INTERVAL_MS = 5000;

/** The id of a snapshot not yet whole: no cursor to resume from. */
const partialId = (epoch: string) => `${epoch}:-1`;

/** A frame and the id it goes out with, if it may be resumed after. */
export type Frame = {
	id: string | null;
	update: AgentStreamUpdate;
	/** The machine's event it was made of; none for the frames of a snapshot. */
	source?: Envelope;
};

/**
 * A user frame carries its clientMessageId; the files uploaded under that id (the attachment
 * store) ride on the frame so the transcript renders them, after a reload as much as live. Looked
 * up once per message.
 */
export function userFiles(deviceId: string, sessionId: string) {
	const ownerKey = codeAttachmentKey(deviceId, sessionId);
	const filesByMessage = new Map<string, Promise<MessageFile[]>>();
	return async (update: AgentStreamUpdate): Promise<AgentStreamUpdate> => {
		if (update.type !== "user" || !update.messageId) return update;
		let files = filesByMessage.get(update.messageId);
		if (!files) {
			files = findAttachments(ownerKey, update.messageId).catch(() => []);
			filesByMessage.set(update.messageId, files);
		}
		const found = await files;
		return found.length ? { ...update, files: found } : update;
	};
}

/** Whether an approval or a question waits, or one asked before the gap was answered in it. */
function asksAtStake(snapshot: Transcript, gap: Envelope[]): boolean {
	if (snapshot.permissions?.length || snapshot.questions?.length) return true;
	const asked = new Set<string>();
	return gap.some(({ event }) => {
		if (event.kind === "permission.asked" || event.kind === "question.asked") {
			asked.add(event.request.id);
			return false;
		}
		return (
			(event.kind === "permission.replied" || event.kind === "question.resolved") &&
			!asked.has(event.requestId)
		);
	});
}

export interface TimelineRequest {
	locals: App.Locals;
	device: CodeDevice;
	deviceId: string;
	sessionId: string;
	/** The id of the last event the client got, to resume from. */
	lastEventId: string | null;
	imageUrl: ToolImageUrl;
	/** Say `reset` before a snapshot even to a client that resumes from nothing. */
	resetFirst?: boolean;
	/** The messages of every snapshot read, before the frames made of them. */
	onTranscript?: (messages: Transcript["messages"]) => void;
	/** A resume is being replayed: the transcript the client holds, and its open thinking. */
	onResume?: (held: Transcript, openPart: string | null) => void | Promise<void>;
	/**
	 * The client gets the published messages (`/api/v3`). Its approvals stay where they were put,
	 * so an ask waiting at a resume takes a reset, and thinking is joined in a loaded message as
	 * it is while it arrives.
	 */
	published?: boolean;
}

/** Writes the frames to `sse`, which closes when the returned promise settles. */
export type Timeline = (
	sse: SseWriter,
	write: (frames: Frame[]) => void,
	/** The sign-in is too old now: say so and close. */
	lapsed: () => void
) => Promise<void>;

/**
 * Subscribes to the session and syncs it, before anything is answered: a computer that cannot be
 * asked throws here (`OpError`).
 */
export async function openTimeline(request: TimelineRequest): Promise<Timeline> {
	const teardown: (() => void)[] = [];
	let opened = false;
	try {
		const timeline = await subscribeAndSync(request, teardown);
		opened = true;
		return timeline;
	} finally {
		if (!opened) teardown.forEach((off) => off());
	}
}

async function subscribeAndSync(
	{
		locals,
		device,
		deviceId,
		sessionId,
		lastEventId,
		imageUrl,
		resetFirst,
		onTranscript,
		onResume,
		published = false,
	}: TimelineRequest,
	/** Gets what undoes the subscriptions, for a caller whose opening fails. */
	teardown: (() => void)[]
): Promise<Timeline> {
	const link = new MachineLink(deviceId);

	// Subscribe first and buffer, so events fired while `session.sync` is in
	// flight are queued rather than lost at the seam. The subscription is
	// on the whole session tree (not just this session): a subagent's
	// approval or question must surface in the parent's view mid-turn,
	// which a parent-id-only subscription would drop.
	const buffered: Envelope[] = [];
	let wake: (() => void) | null = null;
	const notify = () => {
		wake?.();
		wake = null;
	};
	// A subagent's title for its cards' "Subagent ‹title›" label — the
	// roster when it answers, a `session` event when one names it, else
	// the bare "Subagent:" fallback the fold applies. Every subagent heard
	// from is listed, so that its waiting asks can be read again.
	const childTitles = new Map<string, string | null>();
	const childOf = (id: string): ChildContext | undefined =>
		id === sessionId ? undefined : { childId: id, childTitle: childTitles.get(id) ?? null };
	const unsubscribeTree = subscribeSessionTree(deviceId, sessionId, (envelope) => {
		if (envelope.sessionId !== sessionId) {
			const title = envelope.event.kind === "session" ? envelope.event.session.title : null;
			childTitles.set(envelope.sessionId, title ?? childTitles.get(envelope.sessionId) ?? null);
		}
		buffered.push(envelope);
		notify();
	});
	// A link made again may be a new connection, which this subscription is not
	// on (`machines.ts` keeps listeners only when the two overlap): the stream
	// ends, and the client comes back from its cursor.
	let relinked = false;
	let onRelink: (() => void) | undefined;
	const unwatchLink = subscribeDeviceConnection(deviceId, (online) => {
		if (!online) return;
		relinked = true;
		onRelink?.();
	});
	// The mark of the history this stream reads, taken before the read it belongs to.
	let mark = revertMark(deviceId, sessionId);
	let reverted = false;
	const unwatchRevert = onReverted(deviceId, sessionId, () => {
		reverted = true;
		notify();
	});
	const unsubscribe = () => {
		unsubscribeTree();
		unwatchLink();
		unwatchRevert();
	};
	teardown.push(unsubscribe);
	try {
		const { sessions } = await link.sessionChildren({ sessionId });
		for (const child of sessions) childTitles.set(child.id, child.title);
	} catch {
		// The roster is a label nicety, not the stream: without it the
		// cards still arrive, just under the untitled fallback.
	}

	let clientEpoch: string | undefined;
	let clientSeq = 0;
	let clientLast = "";
	let clientOpen = "";
	const [epochPart, seqPart, lastPart, openPart, markPart] = (lastEventId ?? "").split(":");
	// An id without all its fields says too little to resume from.
	if (epochPart && Number.parseInt(seqPart, 10) >= 0 && markPart === mark) {
		clientEpoch = epochPart;
		clientSeq = Number.parseInt(seqPart, 10);
		clientLast = lastPart;
		clientOpen = openPart;
	}

	const pagingCapable = device.backends.some((b) => b.capabilities.historyPaging === true);
	const page = pagingCapable ? { limit: SNAPSHOT_PAGE_LIMIT } : {};
	let lastAssistantError: string | undefined;
	let userMessageIds = new Map<string, string>();
	// The command markers ride the same tracking: seeded from the snapshot,
	// learned live, resolved per part (PROTOCOL.md §7).
	let commandMarkers = new Map<string, { name: string; arguments: string }>();
	// Which part is thinking and which is the answer: a `delta` names only its
	// part, so the type each `part` event announced is kept for the connection's
	// life (machineTimeline's `ThinkingState`).
	let thinking = newThinkingState(published);
	// The messages the client has, and the newest of them, for its cursor.
	const known = new Set<string>();
	let newest: string | undefined;
	const has = (messageId: string) => {
		if (known.has(messageId)) return;
		known.add(messageId);
		newest = messageId;
	};
	// Asks that can still change on the client: a parent's or a subagent's
	// approval (the reviewer may still say something), with the hold and the note
	// its card last went out with, and which cards are a subagent's and unanswered.
	const liveAsks = new Map<
		string,
		{ request: PermissionRequest; child?: ChildContext; held?: boolean; note?: string }
	>();
	const childCards = new Set<string>();
	const noteApproval = (request: PermissionRequest, child?: ChildContext) => {
		liveAsks.set(request.id, { request, child });
		if (child) childCards.add(request.id);
	};
	/** An approval card as it stands now: history reads and file lookups lie between building
	 * a frame and sending it, and the reviewer does not wait for them. */
	const asItStands = (update: AgentStreamUpdate): AgentStreamUpdate => {
		if (
			update.type !== MessageUpdateType.Elicitation ||
			update.subtype !== MessageElicitationUpdateType.Request
		)
			return update;
		const id = update.request.elicitationId;
		const ask = liveAsks.get(id);
		const note = reviewNoteFor(id);
		// An allowed ask is settled by the machine's reply, not by a fresh card.
		if (!ask || note?.allowed) return shownOn(update, questionShown.get(id));
		ask.held = isAskHeld(id);
		ask.note = note?.text;
		return shownOn(
			permissionRequestToUpdate(ask.request, ask.child),
			published ? permissionDigest(withReviewNote(ask.request)) : undefined
		);
	};
	/**
	 * The web answers a card with what it was drawn from (`shown`, `/api/v3/agents/approvals`),
	 * so that an ask changed since is not allowed. The panel's own stream is left as it was.
	 */
	const questionShown = new Map<string, string>();
	const noteQuestion = (id: string, questions: Question[]) => {
		if (published) questionShown.set(id, questionsDigest(questions));
	};
	const shownOn = (
		update: MessageElicitationRequestUpdate,
		shown: string | undefined
	): MessageElicitationRequestUpdate =>
		shown ? { ...update, request: { ...update.request, shown } } : update;
	/** Where the client stands once it has everything up to `seq`: what a resume starts from. */
	const cursor = (epoch: string, seq: number): string => {
		// A delta still waiting for its part is not on the client, and what went
		// out after it would be sent twice by a replay.
		if (childCards.size > 0 || thinking.held.size > 0) return partialId(epoch);
		const last = encodeURIComponent(newest ?? "");
		return `${epoch}:${seq}:${last}:${encodeURIComponent(thinking.openPart ?? "")}:${mark}`;
	};

	// A resume is replayed only when that is certain to show what a fresh load
	// would; otherwise the session as it is now answers it.
	let sync;
	let resumed: Transcript | undefined;
	try {
		// History paging (§6): Cerea asks the newest page only when this
		// machine advertised the capability — an older galopin never sees the
		// field, and answers the whole snapshot exactly as before. The
		// machine double-checks on its side: it trims only when its backend
		// can also serve the older pages, so `hasMore` never promises a page
		// session.history cannot give.
		sync = await link.sessionSync({
			sessionId,
			...(clientEpoch ? { epoch: clientEpoch, afterSeq: clientSeq } : {}),
			...page,
		});
		if (!("snapshot" in sync)) {
			const { epoch, seq, events } = sync;
			const current = await link.sessionSync({ sessionId, ...page });
			if ("snapshot" in current) {
				// What arrived while the stream was opening is replayed too.
				const gap = events
					.concat(
						buffered.filter((e) => e.sessionId === sessionId && e.epoch === epoch && e.seq > seq)
					)
					.filter((e) => e.seq <= current.seq);
				// Every event between the cursor and that snapshot must be in hand.
				const whole =
					current.epoch === epoch &&
					gap.length === current.seq - clientSeq &&
					gap.every((e, i) => e.seq === clientSeq + 1 + i);
				// An ask waiting, or answered while the client was away, cannot be replayed onto
				// what it holds.
				const asks = published && asksAtStake(current.snapshot, gap);
				const atCursor =
					whole && !asks
						? transcriptAtCursor(
								current.snapshot,
								gap.map((e) => e.event),
								clientLast,
								clientOpen
							)
						: null;
				if (atCursor) {
					resumed = current.snapshot;
					onTranscript?.(current.snapshot.messages);
					await onResume?.(atCursor.transcript, atCursor.openPart);
					seedThinking(atCursor.transcript, thinking, atCursor.openPart);
					lastAssistantError = lastAssistantErrorOf(atCursor.transcript);
					userMessageIds = userMessageIdsOf(current.snapshot);
					commandMarkers = commandMarkersOf(current.snapshot);
					for (const { message } of atCursor.transcript.messages) has(message.id);
				} else {
					sync = current;
				}
			}
		}
	} catch (err) {
		// `unavailable` is the routine "this machine is not connected right
		// now" case (R1): `EventSource` reconnects on its own timer, so an
		// offline machine would otherwise warn-log on every single retry for
		// as long as it stays offline. Anything else is unexpected and stays
		// at `warn`.
		if (!(err instanceof OpError) || err.code !== "unavailable") {
			logger.warn({ err, deviceId, sessionId }, "agent stream: session.sync failed");
		}
		throw err;
	}

	const initial: Frame[] = [];
	// One envelope at a time, so that its last frame can carry its id: the id is
	// the watched session's own cursor, so a subagent's frames never have one.
	const foldFrames = (envelope: Envelope): Frame[] => {
		const { event, epoch, seq } = envelope;
		const own = envelope.sessionId === sessionId;
		const child = childOf(envelope.sessionId);
		const folded = foldEnvelopeEvents(
			[envelope],
			lastAssistantError,
			userMessageIds,
			childOf,
			commandMarkers,
			imageUrl,
			thinking
		);
		lastAssistantError = folded.lastAssistantError;
		userMessageIds = folded.userMessageIds;
		commandMarkers = folded.commandMarkers;
		if (own) {
			if (event.kind === "message") has(event.message.id);
			else if (event.kind === "part") has(event.part.messageId);
			else if (event.kind === "delta") has(event.messageId);
		}
		let childAsk = false;
		if (event.kind === "question.asked") {
			noteQuestion(event.request.id, event.request.questions);
		}
		if (event.kind === "permission.asked") {
			noteApproval(event.request, child);
			childAsk = !own;
		} else if (event.kind === "question.asked" && !own) {
			childCards.add(event.request.id);
			childAsk = true;
		} else if (event.kind === "permission.replied" || event.kind === "question.resolved") {
			liveAsks.delete(event.requestId);
			childCards.delete(event.requestId);
		}
		const last = folded.updates.length - 1;
		return folded.updates.map((update, i) => {
			let id: string | null = null;
			if (childAsk) id = partialId(epoch);
			else if (own && i === last) id = cursor(epoch, seq);
			// Cut after the close of a thinking block, a replay would close it again.
			else if (own && i === 0 && update.type === "stream") id = partialId(epoch);
			return { id, update, source: envelope };
		});
	};
	if ("snapshot" in sync) {
		// A relay ask (ADR 0121) is drawn from Cerea's record: load the ones this process has not seen.
		await primeRelayCards(deviceId, sync.snapshot.permissions ?? []);
		onTranscript?.(sync.snapshot.messages);
		// The client holds a transcript already, or part of one.
		const updates: AgentStreamUpdate[] = lastEventId || resetFirst ? [{ type: "reset" }] : [];
		updates.push(...snapshotToUpdates(sync.snapshot, imageUrl, sessionId, thinking, published));
		lastAssistantError = lastAssistantErrorOf(sync.snapshot);
		userMessageIds = userMessageIdsOf(sync.snapshot);
		commandMarkers = commandMarkersOf(sync.snapshot);
		for (const { message } of sync.snapshot.messages ?? []) has(message.id);
		for (const permission of sync.snapshot.permissions ?? []) noteApproval(permission);
		for (const { id, questions } of sync.snapshot.questions ?? []) noteQuestion(id, questions);
		// The snapshot's paging facts, delivered while the first paint is
		// still gated: hasMore says whether older pages exist behind the
		// snapshot, before is the cursor they continue from (the snapshot's
		// own oldest message, which the view's oldest message mirrors).
		// Absent on a machine that never trimmed — nothing pages there.
		// Cerea-internal, like historyDone below.
		if (sync.snapshot.hasMore !== undefined) {
			updates.push({
				type: "historyMeta",
				hasMore: sync.snapshot.hasMore,
				...(sync.snapshot.before ? { before: sync.snapshot.before } : {}),
			});
		}
		initial.push(...updates.map((update) => ({ id: null, update })));
	} else {
		for (const envelope of sync.events) initial.push(...foldFrames(envelope));
		// A card the client holds from before its cursor may have been released
		// by the reviewer meanwhile: it is sent again as it stands.
		await primeRelayCards(deviceId, resumed?.permissions ?? []);
		for (const permission of resumed?.permissions ?? []) {
			noteApproval(permission);
			if (reviewNoteFor(permission.id)?.allowed) continue;
			initial.push({ id: null, update: permissionRequestToUpdate(permission) });
		}
	}

	// Seed the cards for approvals already waiting on a subagent: opening
	// the view mid-turn (or re-opening it after an SSE reconnect, whose
	// cursor only covers the parent) must show the same card the live tail
	// would have carried. A machine older than the snapshot's `questions`
	// field sends none: its waiting question returns on the child's next event.
	const seenChildAsks = new Set<string>();
	const seedChildAsks = async (): Promise<AgentStreamUpdate[]> => {
		const cards: AgentStreamUpdate[] = [];
		for (const [childId, title] of childTitles) {
			try {
				const childSync = await link.sessionSync({ sessionId: childId });
				if (!("snapshot" in childSync)) continue;
				await primeRelayCards(deviceId, childSync.snapshot.permissions ?? []);
				for (const permission of childSync.snapshot.permissions ?? []) {
					if (seenChildAsks.has(permission.id)) continue;
					seenChildAsks.add(permission.id);
					noteApproval(permission, { childId, childTitle: title });
					cards.push(permissionRequestToUpdate(permission, { childId, childTitle: title }));
				}
				for (const { id, questions } of childSync.snapshot.questions ?? []) {
					if (seenChildAsks.has(id)) continue;
					seenChildAsks.add(id);
					childCards.add(id);
					noteQuestion(id, questions);
					cards.push(
						questionRequestedToUpdate({ requestId: id, questions }, { childId, childTitle: title })
					);
				}
			} catch {
				// One child's history failing to load must not fail the parent's
				// stream — the live tail still carries whatever it asks next.
			}
		}
		return cards;
	};
	const seeded = await seedChildAsks();
	const seededId = "snapshot" in sync ? null : partialId(sync.epoch);
	initial.push(...seeded.map((update) => ({ id: seededId, update })));

	// An ask the seed already turned into a card must not fold a second
	// time when its live envelope drains below: the ask was emitted before
	// this subscription started, but it is still pending, so the child's
	// own sync (taken above) and the buffered live tail can both name it.
	const askIdOf = (envelope: Envelope): string | null => {
		if (envelope.sessionId === sessionId) return null;
		const event = envelope.event;
		if (event.kind === "permission.asked") return event.request.id;
		if (event.kind === "question.asked") return event.request.id;
		return null;
	};
	const dedupeSeeded = (envelopes: Envelope[]): Envelope[] =>
		envelopes.filter((envelope) => {
			const id = askIdOf(envelope);
			if (id === null) return true;
			if (seenChildAsks.has(id)) return false;
			seenChildAsks.add(id);
			return true;
		});

	// Drain the buffer: only what arrived strictly after the sync's own
	// cursor, in the same epoch — anything ≤ sync.seq is already covered by
	// `initial`, and a different epoch here means the machine has already
	// moved on again since the sync answered (rare, handled below like any
	// other mid-stream epoch change). The sync's cursor is the parent
	// session's own: a child's envelope is ordered on the child's own
	// sequence, so every same-epoch child envelope buffered here is new.
	// A hole in the sequence, or a replaced part, stops the drain: the live
	// loop answers it.
	const arrived = buffered
		.splice(0)
		.filter((e) =>
			e.sessionId === sessionId
				? e.epoch === sync.epoch && e.seq > sync.seq
				: e.epoch === sync.epoch
		);
	// Where the client stands once the history is whole: past what is drained.
	let openSeq = sync.seq;
	const drained: Frame[] = [];
	for (const [i, envelope] of arrived.entries()) {
		if (envelope.sessionId === sessionId) {
			const { event, seq } = envelope;
			if (seq > openSeq + 1 || (event.kind === "part" && partDiverges(thinking, event))) {
				buffered.push(...arrived.slice(i));
				break;
			}
			openSeq = Math.max(openSeq, seq);
		}
		if (dedupeSeeded([envelope]).length > 0) drained.push(...foldFrames(envelope));
	}

	const withFiles = userFiles(deviceId, sessionId);

	return async (sse, write, lapsed) => {
		let onClose: (() => void) | undefined;
		let currentEpoch = sync.epoch;
		// A frame with no id leaves the client's last event id where the
		// last frame that had one put it. Frames written together are those of one
		// event of the machine.
		const emitAll = (group: Frame[]) =>
			write(group.map((frame) => ({ ...frame, update: asItStands(frame.update) })));
		const emit = (id: string | null, update: AgentStreamUpdate) => emitAll([{ id, update }]);
		// A reset travels the ordinary `update` channel (a frame the
		// client already knows how to route to `consumeAgentUpdates`'s
		// fold), not a distinct SSE event type — one fewer thing the
		// client has to know how to parse.

		sse.onClose(() => {
			onClose?.();
			unsubscribe();
			notify();
		});
		// The hook's /code guard looked at this request once, when it
		// opened. A stream opened while the sign-in was fresh outlives that
		// look, so it ends itself at `authTime + 7d` with a `reauth_required`
		// frame (the guard then refuses its reconnect). Scheduled once, here.
		if (locals.authTime) {
			sse.timeout(freshUntil(locals.authTime).getTime() - Date.now(), () => {
				lapsed();
			});
		}

		try {
			const opening: Frame[] = [
				...initial,
				...drained,
				// The history is fully out: everything above was this
				// connection's replay (the snapshot plus what buffered while it
				// was in flight), everything below is the live tail. The client
				// gates its first paint on this marker — a long transcript
				// renders once, landed at the newest message, rather than
				// progressively from the top (see `AgentHistoryDoneUpdate`).
				{ id: cursor(sync.epoch, openSeq), update: { type: "historyDone" } },
			];
			if ("snapshot" in sync) opening[0].id ??= partialId(sync.epoch);
			for (const frame of opening) {
				if (sse.closed) return;
				emitAll([{ ...frame, update: await withFiles(frame.update) }]);
			}
			// Live tail: every subsequent envelope gets its own id, on its
			// last frame. An epoch change here means the machine's process
			// restarted — its session state (and every seq before this
			// point) is gone — so the client re-folds from scratch.
			// The reviewer judges an ask after the machine announced it, so a
			// live card is emitted before its note exists. When the note
			// lands, the same request is emitted again with it; the client
			// replaces the card's request in place. A held ask went out as a
			// quiet "checking" line; released, it is the user's to answer, so
			// the same request goes again without the hold. Not when the
			// reviewer allowed it: the machine's reply settles the line, and a
			// fresh card would undo that.
			const askAgain = (requestId: string) => {
				const ask = liveAsks.get(requestId);
				if (sse.closed || !ask || reviewNoteFor(requestId)?.allowed) return;
				emit(null, permissionRequestToUpdate(ask.request, ask.child));
			};
			// Released or noted after its card went out and before anything listened.
			const askChanged = () => {
				for (const [requestId, ask] of liveAsks) {
					const released = ask.held && !isAskHeld(requestId);
					if (released || ask.note !== reviewNoteFor(requestId)?.text) askAgain(requestId);
				}
			};
			// Each teardown is registered where its subscription is made: `onClose`
			// runs at once on a stream that closed during the awaits above, so
			// neither can outlive it.
			if (sse.closed) return;
			sse.onClose(
				onReviewNote((requestId, note) => {
					if (!note.allowed) askAgain(requestId);
				})
			);
			sse.onClose(onAskReleased(askAgain));
			askChanged();
			// A re-sync (below) covers every envelope up to its own cursor.
			let coveredEpoch: string | null = null;
			let coveredSeq = -1;
			// Epochs a re-sync found gone: what is still queued of them is dropped.
			const replaced = new Set<string>();
			const covered = (e: Envelope) =>
				replaced.has(e.epoch) ||
				(e.sessionId === sessionId && e.epoch === coveredEpoch && e.seq <= coveredSeq);
			// The session's sequence is contiguous (every kind of event takes one
			// number), so a jump is an event the machine's link dropped. Nothing
			// past a hole goes out: the history that fills it brings it.
			let lastSeq = openSeq;
			let holed = false;
			// Resets are coalesced in one window per stream: a divergence inside
			// the window waits for it to end (one reset covers however many
			// parts diverged), it is never dropped.
			let lastResetAt = 0;
			let resetDue = false;
			let resetTimer: ReturnType<typeof setTimeout> | undefined;
			// A history that cannot be had while events are missing ends the
			// stream: the client reconnects from before them.
			const failed = () => {
				if (holed) sse.close();
				return false;
			};
			const resync = async (): Promise<boolean> => {
				lastResetAt = Date.now();
				resetDue = false;
				reverted = false;
				const read = revertMark(deviceId, sessionId);
				let fresh;
				try {
					fresh = await link.sessionSync({ sessionId, ...page });
				} catch {
					return failed();
				}
				if (sse.closed || !("snapshot" in fresh)) return failed();
				await primeRelayCards(deviceId, fresh.snapshot.permissions ?? []);
				onTranscript?.(fresh.snapshot.messages);
				const freshThinking = newThinkingState(published);
				const updates = snapshotToUpdates(
					fresh.snapshot,
					imageUrl,
					sessionId,
					freshThinking,
					published
				);
				if (fresh.snapshot.hasMore !== undefined) {
					updates.push({
						type: "historyMeta",
						hasMore: fresh.snapshot.hasMore,
						...(fresh.snapshot.before ? { before: fresh.snapshot.before } : {}),
					});
				}
				// The reset empties the client, subagent cards included: they are
				// seeded again, as at open.
				seenChildAsks.clear();
				childCards.clear();
				liveAsks.clear();
				known.clear();
				newest = undefined;
				for (const { message } of fresh.snapshot.messages ?? []) has(message.id);
				for (const permission of fresh.snapshot.permissions ?? []) noteApproval(permission);
				for (const { id, questions } of fresh.snapshot.questions ?? []) {
					noteQuestion(id, questions);
				}
				updates.push(...(await seedChildAsks()));
				const framed: AgentStreamUpdate[] = [];
				for (const update of updates) framed.push(await withFiles(update));
				if (sse.closed) return false;
				if (fresh.epoch !== currentEpoch) replaced.add(currentEpoch);
				currentEpoch = fresh.epoch;
				coveredEpoch = fresh.epoch;
				coveredSeq = fresh.seq;
				lastSeq = fresh.seq;
				holed = false;
				clearTimeout(resetTimer);
				resetTimer = undefined;
				mark = read;
				lastAssistantError = lastAssistantErrorOf(fresh.snapshot);
				userMessageIds = userMessageIdsOf(fresh.snapshot);
				commandMarkers = commandMarkersOf(fresh.snapshot);
				thinking = freshThinking;
				emit(partialId(fresh.epoch), { type: "reset" });
				for (const update of framed) emit(null, update);
				emit(cursor(fresh.epoch, fresh.seq), { type: "historyDone" });
				return true;
			};
			const requestResync = async (): Promise<boolean> => {
				const wait = lastResetAt + RESET_MIN_INTERVAL_MS - Date.now();
				if (wait <= 0) return resync();
				resetTimer ??= setTimeout(() => {
					resetTimer = undefined;
					resetDue = true;
					notify();
				}, wait);
				return false;
			};
			onClose = () => clearTimeout(resetTimer);
			onRelink = () => sse.close();
			if (relinked) return sse.close();
			for (;;) {
				if (sse.closed) return;
				if (reverted) {
					// What the client holds is a history that is gone. Reverts that follow
					// one another within a window share its reset.
					reverted = false;
					holed = true;
					await requestResync();
				} else if (resetDue) await resync();
				if (sse.closed) return;
				const next = buffered.shift();
				if (next !== undefined) {
					if (covered(next)) continue;
					const own = next.sessionId === sessionId;
					if (next.epoch !== currentEpoch) {
						// The machine restarted: its history replaces the client's.
						holed = true;
						await resync();
						if (sse.closed) return;
						if (covered(next)) continue;
						currentEpoch = next.epoch;
						if (own) lastSeq = next.seq - 1;
					}
					if (own && next.seq > lastSeq + 1) {
						holed = true;
						await requestResync();
						if (sse.closed) return;
						if (covered(next)) continue;
					}
					if (own) {
						// Waiting for the reset that fills the hole.
						if (holed && resetTimer) continue;
						// Also after a machine that answered short of this event, so
						// that one hole asks for one reset.
						holed = false;
						lastSeq = Math.max(lastSeq, next.seq);
					}
					const child = childOf(next.sessionId);
					// A part event for text the client already holds, that is not an
					// extension of it: the backend replaced the part (healing text a
					// gap truncated). Deltas cannot say that, so the client is reset
					// and re-folded from a fresh snapshot, coalesced per stream window.
					if (!child && next.event.kind === "part" && partDiverges(thinking, next.event)) {
						if (await requestResync()) continue;
						if (sse.closed) return;
					}
					// A re-announced ask this connection already carded
					// folds once — its resolutions still flow, only the
					// duplicate request is dropped.
					if (dedupeSeeded([next]).length === 0) continue;
					// A relay ask is drawn from the Mongo record, even when this process lost its view.
					if (next.event.kind === "permission.asked") {
						await primeRelayCards(deviceId, [next.event.request]);
					}
					const group: Frame[] = [];
					for (const frame of foldFrames(next)) {
						group.push({ ...frame, update: await withFiles(frame.update) });
					}
					emitAll(group);
					continue;
				}
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		} catch (err) {
			logger.warn({ err, deviceId, sessionId }, "agent stream: bridge ended");
		}
	};
}
