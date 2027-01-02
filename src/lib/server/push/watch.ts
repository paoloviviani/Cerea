/**
 * The triggers: where the app learns that something is worth a push.
 *
 * Four sources, each a few lines that call `notifyUser`:
 *
 * - **A coding machine's events** (`observeMachineEvent`, called from the
 *   machine link for *every* event of *every* session, watched or not: a
 *   person with the tab closed is exactly who needs the push). An ask for
 *   permission or an answer is `permission`; a root session going from busy
 *   to idle after `LONG_TURN_MS` is `agentTurn`; a failed background task is
 *   `backgroundTask`.
 * - **A scheduled run**, which is an agent turn started by the scheduler.
 *   `afterScheduleRun` hears the dispatch's own outcome, and remembers the
 *   session so that the turn's end, heard through the machine events, is the
 *   run's end. It replaces `agentTurn` for that session: one notification
 *   for one thing.
 * - **A chat generation** (`chatTurnFinished`), default off.
 *
 * A root session that ends (busy to idle, nothing asked, no subagent and no background command
 * at work) is also told to `code/chatWake.ts` (`sessionEnded`): when a chat started it, that chat
 * is picked up and the wake sends the notification, so the generic "An agent finished" push is left
 * out.
 *
 * A turn that ends while such work goes on is held: nothing is sent. The turn that follows (the
 * work's report) counts, or, when the work goes and no turn starts, the held end goes out, once
 * the computer is connected. An end whose last background command finished during the turn is held
 * the same way, since the report's turn is still to come. A deleted session tells nothing.
 *
 * What is at work is heard from events, which can be missed, so it is set right from each complete
 * session list the event feed (`code/agentFeed.ts`) asks a computer for.
 *
 * State here is in memory and bounded; a restart forgets a turn in flight,
 * which loses one notification and never sends a wrong one.
 */

import type { ObjectId } from "mongodb";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { logger } from "#lib/server/logger.ts";
import { agentFeedOnline, followSessionLists } from "#lib/server/code/agentFeed.ts";
import { parseBackgroundTaskXml } from "#lib/server/code/machineTimeline.ts";
import { holdAsk, releaseAsk } from "#lib/server/review/wording.ts";
import type { Envelope, Session } from "#lib/types/machineProtocol.ts";
import type { ScheduleRun } from "#lib/types/Schedule.ts";
import { LONG_TURN_MS, type PushEvent } from "#lib/utils/pushEvents.ts";
import { notifyUser, type PushMessage } from "./notify";

type Notify = (userId: OwnerKey, event: PushEvent, message: PushMessage) => unknown;

interface Deps {
	notify: Notify;
	now: () => number;
	/**
	 * The reviewer (ADR 0107). Given an ask, it decides whether the "needs you" push goes out: it
	 * calls `push` (with a note saying why the ask comes to the user) or, when it answered the ask
	 * itself, never. Absent in specs of the push triggers alone: the push then goes out at once.
	 */
	review?: (
		userId: ObjectId,
		deviceId: string,
		envelope: Envelope,
		push: (note?: string) => void
	) => Promise<void>;
	/**
	 * Relayed coordination (ADR 0121): a relay ask is held and recorded as a ticket from Cerea's own
	 * reads, then answered by what the user's permissions allow, or released and pushed. Absent in
	 * specs of the push triggers alone: a relay ask then goes out as an ordinary one.
	 */
	relay?: (
		userId: ObjectId,
		deviceId: string,
		envelope: Envelope,
		send: (body: string) => void
	) => void;
	/**
	 * A root session ended (ADR 0106 amendment). Resolves true when a chat will be picked up for it,
	 * which then owns the notification. Absent in specs of the push triggers alone.
	 */
	sessionEnded?: (
		userId: ObjectId,
		deviceId: string,
		sessionId: string,
		outcome: "ended" | "failed"
	) => Promise<boolean>;
	/** A root session ended: a step a scheduled run changed on it is put back. Absent in specs. */
	stepRestore?: (userId: ObjectId, deviceId: string, sessionId: string) => void;
}

const realDeps: Deps = {
	notify: (u, e, m) => notifyUser(u, e, m),
	now: () => Date.now(),
	// Loaded when used: the review service reaches the machine link, which reaches this module.
	review: async (u, d, e, push) =>
		(await import("#lib/server/review/service.ts")).reviewPermissionAsk(u, d, e, push),
	relay: (u, d, e, send) => {
		if (e.event.kind !== "permission.asked") return;
		const { id, sessionId } = e.event.request;
		// Held before the module is loaded, so nothing shows the ask in between.
		holdAsk(id, [sessionId, e.sessionId, e.rootSessionId]);
		void import("#lib/server/code/relay/cards.ts")
			.then((m) => m.observeRelayAsk(u, d, e, send))
			.catch((err) => {
				logger.warn({ err: String(err) }, "relay: could not record an ask");
				releaseAsk(id);
			});
	},
	// Loaded when used: the wake reaches the machine link, which reaches this module.
	sessionEnded: async (u, d, s, o) =>
		(await import("#lib/server/code/chatWake.ts")).onAgentSessionEnded(u, d, s, o),
	stepRestore: (u, d, s) =>
		void import("#lib/server/code/scheduleStepRestore.ts")
			.then((m) => m.restoreScheduleStep(u, d, s))
			.catch((err) => logger.warn({ err: String(err) }, "schedule: could not restore a step")),
};

const MAX_TRACKED = 2000;
const STALE_MS = 6 * 3600_000;

/** How long a held end waits, its work gone, for the turn that reports it. Mutable for specs. */
export const watchTiming = {
	releaseMs: 10_000,
	/** The same after a disconnect, when no whole session list says how things stand. */
	settleMs: 5 * 60_000,
};

interface TurnState {
	busySince: number;
	failed: boolean;
}

const turns = new Map<string, TurnState>();
const scheduledSessions = new Map<
	string,
	{ userId: OwnerKey; name: string; scheduleId: string; at: number }
>();
/**
 * Subagents at work, by their root session. opencode 2 runs every subagent in the background, so
 * a scheduled run's parent can go idle while children still work (and their report starts a new
 * parent turn): the run is not finished until they are.
 */
const workingChildren = new Map<string, Map<string, number>>();
/** Sessions with background commands being waited for, by their root session, as above. */
const runningCommands = new Map<string, Map<string, number>>();
/** Turns that ended while work went on, by root session. */
interface HeldEnd {
	userId: ObjectId;
	deviceId: string;
	envelope: Envelope;
	turn: TurnState;
	deps: Deps;
	/** The release wait, once nothing is at work. */
	timer?: ReturnType<typeof setTimeout>;
	/** That wait ran out with the computer offline: a slow one runs until a list or event settles it. */
	unsettled?: boolean;
	/** Until the work gets too old to be waited for, while something is. */
	ageTimer?: ReturnType<typeof setTimeout>;
}
const heldEnds = new Map<string, HeldEnd>();
/** When a root's last background command went, until a turn starts or ends. */
const droppedAt = new Map<string, number>();
/** By session, the order in which it was last heard of: a list asked before that does not undo it. */
const heardAt = new Map<string, number>();
let heard = 0;
const announced = new Map<string, number>();
/** Asks (approvals, questions) not yet answered, by `device:requestId`, with the root session they belong to. */
const openAsks = new Map<string, string>();

function hasOpenAsk(rootKey: string): boolean {
	for (const root of openAsks.values()) if (root === rootKey) return true;
	return false;
}

/** Sets a key as the latest, keeping the map bounded. */
function setLatest(map: Map<string, number>, k: string, value: number) {
	map.delete(k);
	if (map.size >= MAX_TRACKED) map.delete(map.keys().next().value as string);
	map.set(k, value);
}

/** Forget a root's sessions that stopped reporting (a missed idle). */
function expire(map: Map<string, Map<string, number>>, root: string, now: number) {
	const entries = map.get(root);
	if (!entries) return;
	for (const [id, at] of entries) if (now - at > STALE_MS) entries.delete(id);
	if (!entries.size) map.delete(root);
}

/** The same for every root, keeping the map bounded. A held end left with no work is released. */
function prune(map: Map<string, Map<string, number>>, now: number) {
	for (const root of map.keys()) {
		expire(map, root, now);
		if (!map.has(root)) recheckHeld(root);
	}
	while (map.size > MAX_TRACKED) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
		recheckHeld(oldest);
	}
}

/** One session of a root's set of those at work. */
function noteWork(
	map: Map<string, Map<string, number>>,
	rootKey: string,
	sessionId: string,
	atWork: boolean,
	now: number
) {
	const entries = map.get(rootKey) ?? new Map<string, number>();
	if (atWork) entries.set(sessionId, now);
	else entries.delete(sessionId);
	for (const [id, at] of entries) if (now - at > STALE_MS) entries.delete(id);
	if (entries.size) map.set(rootKey, entries);
	else map.delete(rootKey);
	if (map.size > MAX_TRACKED) prune(map, now);
}

const hasWork = (rootKey: string) =>
	Boolean(workingChildren.get(rootKey)?.size || runningCommands.get(rootKey)?.size);

/** Whether this session's turn ended and its end is still to be told (`heldEnds`). */
export const endIsHeld = (deviceId: string, sessionId: string): boolean =>
	heldEnds.has(key(deviceId, sessionId));

function dropHeld(rootKey: string) {
	clearTimeout(heldEnds.get(rootKey)?.timer);
	clearTimeout(heldEnds.get(rootKey)?.ageTimer);
	heldEnds.delete(rootKey);
}

/** Starts, or calls off, the wait of a held end as its work goes or comes back. */
function recheckHeld(rootKey: string) {
	const held = heldEnds.get(rootKey);
	if (!held) return;
	clearTimeout(held.ageTimer);
	if (hasWork(rootKey)) {
		clearTimeout(held.timer);
		held.timer = undefined;
		const newest = Math.max(
			...(workingChildren.get(rootKey)?.values() ?? []),
			...(runningCommands.get(rootKey)?.values() ?? [])
		);
		held.ageTimer = setTimeout(
			() => {
				expire(workingChildren, rootKey, held.deps.now());
				expire(runningCommands, rootKey, held.deps.now());
				recheckHeld(rootKey);
			},
			newest + STALE_MS + 1 - held.deps.now()
		);
		held.ageTimer.unref?.();
		return;
	}
	if (held.timer && !held.unsettled) return;
	held.unsettled = false;
	waitToRelease(rootKey, held, watchTiming.releaseMs);
}

function waitToRelease(rootKey: string, held: HeldEnd, ms: number) {
	clearTimeout(held.timer);
	const wasOnline = agentFeedOnline(held.deviceId);
	held.timer = setTimeout(() => {
		// Offline, the report may be running unheard: the list asked on reconnect settles it. One
		// that never comes whole must not hold the end for ever: a slow wait spent online does.
		const online = agentFeedOnline(held.deviceId);
		if (!online || (held.unsettled && !wasOnline)) {
			held.unsettled = true;
			waitToRelease(rootKey, held, watchTiming.settleMs);
			return;
		}
		dropHeld(rootKey);
		try {
			deliverEnd(held.userId, held.deviceId, held.envelope, held.turn, held.deps);
		} catch (err) {
			logger.warn({ err: String(err) }, "push: trigger failed");
		}
	}, ms);
	held.timer.unref?.();
}

const key = (deviceId: string, sessionId: string) => `${deviceId}:${sessionId}`;

function sweep(map: Map<string, { at?: number; busySince?: number }>, now: number) {
	if (map.size < MAX_TRACKED) return;
	for (const [k, v] of map) {
		const at = v.at ?? v.busySince ?? 0;
		if (now - at > STALE_MS) map.delete(k);
	}
	// Still over: drop the oldest insertions (Map iterates in insertion order).
	for (const k of map.keys()) {
		if (map.size < MAX_TRACKED) break;
		map.delete(k);
	}
}

/** Something of this computer that only its session list can settle. */
function holdsWork(deviceId: string): boolean {
	const prefix = key(deviceId, "");
	return [heldEnds, runningCommands, workingChildren].some((map) =>
		[...map.keys()].some((k) => k.startsWith(prefix))
	);
}

const atWork = (s: Session) => s.status === "busy" || s.status === "retry";

/**
 * Sets what is at work, and the held ends, right from a computer's complete session list, asked
 * when `asOf` was the latest heard. A session heard of since is left as it is. One the list lacks
 * is gone, without an end, unless the engine only lists what it has seen (`fromMemory`).
 */
function reconcile(deviceId: string, sessions: Session[], fromMemory: boolean, asOf: number) {
	const prefix = key(deviceId, "");
	const listed = new Map(sessions.map((s) => [s.id, s]));
	const newer = (k: string) => (heardAt.get(k) ?? 0) > asOf;
	const gone = (id: string) => !fromMemory && !listed.has(id) && !newer(key(deviceId, id));

	const resumed = new Set<string>();
	for (const [rk, held] of heldEnds) {
		if (!rk.startsWith(prefix) || newer(rk)) continue;
		const id = rk.slice(prefix.length);
		if (gone(id)) {
			dropHeld(rk);
			continue;
		}
		const session = listed.get(id);
		if (!session || !atWork(session)) continue;
		// Its busy was missed: the end of the turn now running is the one that counts.
		droppedAt.delete(rk);
		turns.set(rk, { busySince: held.turn.busySince, failed: false });
		resumed.add(rk);
		dropHeld(rk);
	}

	const now = (rk: string) => heldEnds.get(rk)?.deps.now() ?? Date.now();
	for (const map of [runningCommands, workingChildren]) {
		for (const [rk, entries] of map) {
			if (!rk.startsWith(prefix)) continue;
			for (const id of entries.keys()) {
				if (newer(key(deviceId, id))) continue;
				const session = listed.get(id);
				if (!session) {
					if (gone(id)) entries.delete(id);
					continue;
				}
				const still = map === runningCommands ? session.background?.running : atWork(session);
				if (still) continue;
				entries.delete(id);
				// Gone unheard during a turn: its report is still to come, unless this turn is it.
				if (map === runningCommands && !entries.size && turns.has(rk) && !resumed.has(rk)) {
					setLatest(droppedAt, rk, now(rk));
				}
			}
			if (!entries.size) map.delete(rk);
		}
	}
	// What is at work and was not heard of, or was last heard of long ago.
	for (const s of sessions) {
		if (newer(key(deviceId, s.id))) continue;
		const rk = key(deviceId, s.rootId || s.id);
		if (s.background?.running) noteWork(runningCommands, rk, s.id, true, now(rk));
		if (s.rootId && s.rootId !== s.id && atWork(s)) {
			noteWork(workingChildren, rk, s.id, true, now(rk));
		}
	}
	for (const rk of heldEnds.keys()) if (rk.startsWith(prefix)) recheckHeld(rk);
}

/** A deleted session, as a root and as part of another's work. */
function forget(deviceId: string, sessionId: string) {
	const k = key(deviceId, sessionId);
	// A list asked before this does not bring its work back.
	setLatest(heardAt, k, ++heard);
	dropHeld(k);
	for (const map of [turns, droppedAt, scheduledSessions, runningCommands, workingChildren]) {
		map.delete(k);
	}
	const prefix = key(deviceId, "");
	for (const map of [runningCommands, workingChildren]) {
		for (const [rk, entries] of map) {
			if (!rk.startsWith(prefix) || !entries.delete(sessionId)) continue;
			if (!entries.size) map.delete(rk);
			recheckHeld(rk);
		}
	}
}

followSessionLists({
	holds: holdsWork,
	forgot: (deviceId, sessionId) => safely(() => forget(deviceId, sessionId)),
	asking: (deviceId) => {
		const asOf = heard;
		return ({ sessions, fromMemory }) =>
			safely(() => reconcile(deviceId, sessions, fromMemory === true, asOf));
	},
});

export function agentUrl(deviceId: string, sessionId: string): string {
	return `/code?device=${encodeURIComponent(deviceId)}&agent=${encodeURIComponent(sessionId)}`;
}

/** An ask is announced once however many times the machine repeats it. */
function firstTime(id: string, now: number): boolean {
	if (announced.has(id)) return false;
	announced.set(id, now);
	if (announced.size > MAX_TRACKED) {
		for (const k of announced.keys()) {
			if (announced.size <= MAX_TRACKED / 2) break;
			announced.delete(k);
		}
	}
	return true;
}

/**
 * One envelope from a machine owned by `userId`. Synchronous and cheap on the
 * common path (a token delta returns on its first line): it runs for every
 * event the machine link receives.
 */
export function observeMachineEvent(
	userId: ObjectId,
	deviceId: string,
	envelope: Envelope,
	deps: Deps = realDeps
): void {
	const { event, sessionId } = envelope;
	switch (event.kind) {
		case "permission.asked":
		case "question.asked": {
			const id = event.request.id;
			if (openAsks.size >= MAX_TRACKED) openAsks.delete(openAsks.keys().next().value as string);
			openAsks.set(`${deviceId}:${id}`, key(deviceId, envelope.rootSessionId ?? sessionId));
			if (!firstTime(`${deviceId}:${id}`, deps.now())) return;
			let sent = false;
			const push = (note?: string) => {
				if (sent) return;
				sent = true;
				deps.notify(userId, "permission", {
					title: "An agent needs you",
					body:
						(event.kind === "permission.asked"
							? "A coding agent is waiting for your approval."
							: "A coding agent has a question for you.") + (note ? ` ${note}.` : ""),
					path: agentUrl(deviceId, envelope.rootSessionId ?? sessionId),
					tag: `ask-${id}`,
				});
			};
			// A relay ask (ADR 0121) is Cerea's to record before anything else sees it: held, written
			// as a ticket from Cerea's own reads, then answered or released and pushed with its own
			// words. The reviewer sees one only through that record (`code/relay/cards.ts`).
			if (
				event.kind === "permission.asked" &&
				event.request.metadata !== undefined &&
				Object.hasOwn(event.request.metadata, "relay") &&
				deps.relay
			) {
				deps.relay(userId, deviceId, envelope, (body) =>
					deps.notify(userId, "permission", {
						title: "An agent needs you",
						body,
						path: agentUrl(deviceId, envelope.rootSessionId ?? sessionId),
						tag: `ask-${id}`,
					})
				);
				return;
			}
			// A permission ask on an Auto session is held for the reviewer; a question never is.
			if (event.kind === "permission.asked" && deps.review) {
				// The card is held too, not only the push: it is shown (and counted) when the reviewer
				// escalates or gives up, never in the instant before it decides. Set here, before the
				// watchers of this envelope run, so none can show it first.
				holdAsk(id, [event.request.sessionId, sessionId, envelope.rootSessionId]);
				// Whatever goes wrong inside, the user is told: a held push must never be lost.
				deps.review(userId, deviceId, envelope, push).catch((err) => {
					logger.warn({ err: String(err) }, "review: failed, pushing");
					releaseAsk(id);
					push();
				});
				return;
			}
			push();
			return;
		}
		case "status": {
			const k = key(deviceId, sessionId);
			setLatest(heardAt, k, ++heard);
			if (envelope.rootSessionId && envelope.rootSessionId !== sessionId) {
				const rk = key(deviceId, envelope.rootSessionId);
				if (event.status !== "error") {
					noteWork(workingChildren, rk, sessionId, event.status !== "idle", deps.now());
					recheckHeld(rk);
				}
			}
			if (event.status === "busy" || event.status === "retry") {
				if (!turns.has(k)) {
					sweep(turns, deps.now());
					// A held end gives way to this turn, which keeps its start: a long job is one.
					const since = heldEnds.get(k)?.turn.busySince;
					// A command that went before this turn has nothing more to say after it.
					droppedAt.delete(k);
					dropHeld(k);
					turns.set(k, { busySince: since ?? deps.now(), failed: false });
				}
				return;
			}
			if (event.status !== "idle") return;
			const turn = turns.get(k);
			if (!turn) return;
			turns.delete(k);
			turnEnded(userId, deviceId, envelope, turn, deps);
			return;
		}
		case "background": {
			const rk = key(deviceId, envelope.rootSessionId ?? sessionId);
			setLatest(heardAt, key(deviceId, sessionId), ++heard);
			const had = runningCommands.has(rk);
			noteWork(runningCommands, rk, sessionId, event.running > 0, deps.now());
			if (had && !runningCommands.has(rk)) setLatest(droppedAt, rk, deps.now());
			recheckHeld(rk);
			return;
		}
		case "permission.replied":
			openAsks.delete(`${deviceId}:${event.requestId}`);
			return;
		case "question.resolved":
			openAsks.delete(`${deviceId}:${event.requestId}`);
			return;
		case "error": {
			const turn = turns.get(key(deviceId, sessionId));
			if (turn) turn.failed = true;
			return;
		}
		case "part": {
			const part = event.part;
			if (part.type !== "text" || !part.synthetic) return;
			const task = parseBackgroundTaskXml(part.text);
			if (task?.state !== "error") return;
			if (!firstTime(`${deviceId}:task:${task.id}`, deps.now())) return;
			deps.notify(userId, "backgroundTask", {
				title: "A background task failed",
				body: "An agent's background task ended with an error.",
				path: agentUrl(deviceId, envelope.rootSessionId ?? sessionId),
				tag: `task-${task.id}`,
			});
			return;
		}
		default:
			return;
	}
}

function turnEnded(
	userId: ObjectId,
	deviceId: string,
	envelope: Envelope,
	turn: TurnState,
	deps: Deps
): void {
	const { sessionId } = envelope;
	const rk = key(deviceId, sessionId);
	prune(workingChildren, deps.now());
	prune(runningCommands, deps.now());
	const scheduled = scheduledSessions.get(rk);
	// A subagent finishing is part of its parent's turn, not an event.
	if (!scheduled && envelope.rootSessionId && envelope.rootSessionId !== sessionId) return;
	// A command that has just gone has its report still to come.
	const dropped = droppedAt.delete(rk);
	if ((hasWork(rk) || dropped) && (scheduled || !hasOpenAsk(rk))) {
		// Idle, but not finished: the report of the subagents or commands starts another turn of
		// this session, and that turn's end is what tells.
		if (heldEnds.size >= MAX_TRACKED) dropHeld(heldEnds.keys().next().value as string);
		dropHeld(rk);
		heldEnds.set(rk, { userId, deviceId, envelope, turn, deps });
		recheckHeld(rk);
		return;
	}
	deliverEnd(userId, deviceId, envelope, turn, deps);
}

function deliverEnd(
	userId: ObjectId,
	deviceId: string,
	envelope: Envelope,
	turn: TurnState,
	deps: Deps
): void {
	const { sessionId } = envelope;
	const rk = key(deviceId, sessionId);
	// Before a scheduled run's own notification, which returns early.
	deps.stepRestore?.(userId, deviceId, envelope.rootSessionId || sessionId);
	const scheduled = scheduledSessions.get(rk);
	if (scheduled) {
		scheduledSessions.delete(key(deviceId, sessionId));
		deps.notify(scheduled.userId, "scheduleRun", {
			title: turn.failed ? "Scheduled run failed" : "Scheduled run finished",
			body: turn.failed
				? `"${scheduled.name}" stopped with an error.`
				: `"${scheduled.name}" has finished.`,
			path: agentUrl(deviceId, sessionId),
			tag: `schedule-${scheduled.scheduleId}`,
		});
		return;
	}
	const generic = () => {
		if (deps.now() - turn.busySince < LONG_TURN_MS) return;
		deps.notify(userId, "agentTurn", {
			title: turn.failed ? "An agent stopped with an error" : "An agent finished",
			body: turn.failed
				? "A long coding turn ended with an error."
				: "A long coding turn has finished.",
			path: agentUrl(deviceId, sessionId),
			tag: `turn-${sessionId}`,
		});
	};
	// Not an end while an approval or a question is open: the end that follows the answer is the
	// one that counts.
	if (!deps.sessionEnded || hasOpenAsk(rk)) {
		generic();
		return;
	}
	deps.sessionEnded(userId, deviceId, sessionId, turn.failed ? "failed" : "ended").then(
		(claimed) => {
			if (!claimed) generic();
		},
		(err) => {
			logger.warn({ err: String(err) }, "chat wake: could not queue");
			generic();
		}
	);
}

/**
 * The scheduler's record of one occurrence. A dispatch that failed or found
 * the machine offline is the whole story (nothing will run), so it is told
 * now; one that was sent starts a turn whose end is told later.
 */
export function afterScheduleRun(
	run: Pick<
		ScheduleRun,
		"status" | "kind" | "userId" | "scheduleName" | "scheduleId" | "result" | "detail"
	>,
	deps: Deps = realDeps
): void {
	const list = `/tools/schedules?kind=${run.kind}`;
	if (run.status === "failed" || run.status === "missed-offline") {
		deps.notify(run.userId, "scheduleRun", {
			title: run.status === "failed" ? "Scheduled run failed" : "Scheduled run missed",
			body:
				run.status === "failed"
					? `"${run.scheduleName}" could not run.`
					: `"${run.scheduleName}" did not run: the machine was offline.`,
			// A chat schedule's own answer lives in its conversation; anything else in the list.
			path:
				run.result?.type === "chat" && run.result.ids["conversationId"]
					? `/conversation/${run.result.ids["conversationId"]}`
					: list,
			tag: `schedule-${run.scheduleId.toString()}`,
		});
		return;
	}
	if (run.status === "skipped-no-access") {
		deps.notify(run.userId, "scheduleRun", {
			title: "Scheduled run skipped",
			body: `"${run.scheduleName}" did not run: sign in again to give it background access.`,
			path: list,
			tag: `schedule-${run.scheduleId.toString()}`,
		});
		return;
	}
	if (run.status !== "sent") return;
	const deviceId = run.result?.ids["deviceId"];
	const sessionId = run.result?.ids["sessionId"];
	if (!deviceId || !sessionId) return;
	sweep(scheduledSessions, deps.now());
	scheduledSessions.set(key(deviceId, sessionId), {
		userId: run.userId,
		name: run.scheduleName,
		scheduleId: run.scheduleId.toString(),
		at: deps.now(),
	});
}

/** A chat generation ended. Only a long one that completed is news. */
export function chatTurnFinished(
	params: {
		userId: ObjectId | undefined;
		conversationId: ObjectId;
		startedAt: number;
		status: string;
	},
	deps: Deps = realDeps
): void {
	if (!params.userId || params.status !== "completed") return;
	if (deps.now() - params.startedAt < LONG_TURN_MS) return;
	deps.notify(params.userId, "chatTurn", {
		title: "Your answer is ready",
		body: "A long chat reply has finished.",
		path: `/conversation/${params.conversationId.toString()}`,
		tag: `chat-${params.conversationId.toString()}`,
	});
}

export function _resetWatchState(): void {
	turns.clear();
	scheduledSessions.clear();
	workingChildren.clear();
	runningCommands.clear();
	for (const rootKey of heldEnds.keys()) dropHeld(rootKey);
	announced.clear();
	openAsks.clear();
	droppedAt.clear();
	heardAt.clear();
}

/** Log-and-continue wrapper for the call sites: a push must never break what it reports. */
export function safely(fn: () => void): void {
	try {
		fn();
	} catch (err) {
		logger.warn({ err: String(err) }, "push: trigger failed");
	}
}
