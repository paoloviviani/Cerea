/**
 * Whether a relayed call needs a card (ADR 0121): the caller session's step decides it (Auto and
 * Allow run it), and every read failure or doubt is a card.
 *
 * The step is never the caller computer's word alone. Cerea also needs its own record that the user
 * put that session on the step, and takes the stricter of the two. The record is the /code audit
 * trail, which every place Cerea sets a step for the user writes: the composer and the API
 * (`permission.mode`, outcome `sent`), the chat's `agent_start` (outcome `ok`) and a scheduled run
 * whose step a person chose. No row at all (they expire after 90 days) means a card. A stricter step the
 * computer refused still counts: the user chose it, and the computer must not keep the looser one.
 */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { MachineLink, deviceMachineCapabilities } from "#lib/server/code/machines.ts";
import { createdAt } from "#lib/server/code/startingChat.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { parseMachineAgents, type Session } from "#lib/types/machineProtocol.ts";
import type { RelayOp } from "#lib/types/CodeRelay.ts";
import { looser, wordOf, type Word } from "./facts";

export type RelayRoute = "run" | "card";

/** What a call from a session on `step` gets. */
export function routeFor(step: Word | null): RelayRoute {
	return step === "allow" || step === "auto" ? "run" : "card";
}

/** How far the computer's clock may run behind Cerea's before an old session's row could count. */
const CLOCK_SKEW_MS = 60_000;

const WORDS: Record<string, Word> = { deny: "plan", ask: "ask", auto: "auto", allow: "allow" };

/** Newest rows read for one session; more refusals than this in a row read as no record. */
const MAX_ROWS = 50;

/**
 * The step the audit rows say the user put this session on, or null: the newest one the computer took,
 * or a stricter one it refused since. Null too for a session deleted in Cerea. Rows from before the
 * session existed are an earlier session's under the same id (goose reuses ids): the computer's
 * creation time bounds them, and so does Cerea's own creation record where it has one.
 */
export async function recordedStep(
	userId: ObjectId,
	deviceId: string,
	session: Session
): Promise<Word | null> {
	const owner = await ownerFilterValue(userId);
	const born = Date.parse(session.createdAt);
	if (!Number.isFinite(born)) return null;
	const made = await createdAt(owner, deviceId, session.id);
	const rows = collections.codeAudit.find(
		{
			userId: owner,
			deviceId: new ObjectId(deviceId),
			sessionId: session.id,
			$or: [
				{ action: "permission.mode", outcome: { $in: ["sent", "refused"] } },
				{ action: "agent.start", outcome: "ok" },
				{ action: "session.mode" },
				{ action: "session.delete" },
			],
			at: { $gte: new Date(Math.max(born - CLOCK_SKEW_MS, made?.getTime() ?? 0)) },
		},
		{
			sort: { at: -1, _id: -1 },
			limit: MAX_ROWS,
			projection: { action: 1, outcome: 1, mode: 1 },
		}
	);
	let refused: Word | null = null;
	let modeSeen = false;
	for await (const row of rows) {
		if (row.action === "session.mode") {
			// Only the newest mode counts, and only Plan narrows the step.
			if (!modeSeen && row.mode === "plan") return "plan";
			modeSeen = true;
			continue;
		}
		const word = row.mode ? WORDS[row.mode] : undefined;
		if (row.action === "session.delete" || !word) return null;
		if (row.outcome !== "refused") return refused && looser(word, refused) ? refused : word;
		if (!refused || looser(refused, word)) refused = word;
	}
	return null;
}

/** How many `spawnedBy` links are followed to the session whose step a spawned one was given. */
const MAX_SPAWN_LINKS = 3;

/**
 * The step to act on for a calling session: the stricter of what its computer says now and what
 * Cerea recorded. Null when there is no record, or anything about it cannot be read.
 *
 * A session another one on the same computer started has no row of its own: galopin copies Allow,
 * and only Allow, to it, so the spawner's Allow is its record while it is still on Allow itself.
 */
export async function callerStep(
	userId: ObjectId,
	deviceId: string,
	sessionId: string
): Promise<Word | null> {
	const link = new MachineLink(deviceId);
	let { session } = await link.sessionGet({ sessionId });
	if (session.parentId) return null;
	const claim = wordOf(session);
	const own = await recordedStep(userId, deviceId, session);
	if (own) return looser(claim, own) ? own : claim;
	for (let hops = 0; hops < MAX_SPAWN_LINKS && claim === "allow"; hops++) {
		const spawner = session.spawnedBy;
		if (!spawner || spawner.computerId) break;
		({ session } = await link.sessionGet({ sessionId: spawner.sessionId }));
		if (wordOf(session) !== "allow") return null;
		const record = await recordedStep(userId, deviceId, session);
		if (record) return record === "allow" ? "allow" : null;
	}
	return null;
}

/** What a call would start a turn in. */
export interface RelayTarget {
	computerId: string;
	op: RelayOp;
	sessionId?: string | undefined;
}

/** Whether the agent of a session, or a computer's default agent, is on the user's own settings. */
async function onOwnSettings(deviceId: string, sessionId?: string): Promise<boolean> {
	// An older galopin has no such setting.
	if (deviceMachineCapabilities(deviceId)?.agentSetup !== true) return false;
	const link = new MachineLink(deviceId);
	const backend = sessionId ? (await link.sessionGet({ sessionId })).session.backend : undefined;
	const agents = parseMachineAgents(await link.agentsList());
	const agent = agents.find((a) => (backend ? a.backend === backend : a.default));
	return agent?.setup === "own";
}

/**
 * Whether a call starts a turn on an agent on the user's own settings, from a session whose agent
 * is not: its own rules decide what it asks about, so it is more than the caller has (ADR 0180).
 */
export async function ownSetupEscalation(
	callerDeviceId: string,
	callerSessionId: string,
	target: RelayTarget
): Promise<boolean> {
	if (target.op === "read") return false;
	return (
		(await onOwnSettings(target.computerId, target.sessionId)) &&
		!(await onOwnSettings(callerDeviceId, callerSessionId))
	);
}

/** The route of one call, read now. Never throws: what cannot be read is a card. */
export async function relayRoute(
	userId: ObjectId,
	deviceId: string,
	sessionId: string,
	target: RelayTarget
): Promise<RelayRoute> {
	try {
		const step = await callerStep(userId, deviceId, sessionId);
		// A caller on Allow already runs anything unasked; any other step is asked.
		if (step !== "allow" && (await ownSetupEscalation(deviceId, sessionId, target))) return "card";
		return routeFor(step);
	} catch (err) {
		logger.warn({ err: String(err), deviceId }, "relay: could not decide, asking the user");
		return "card";
	}
}

/**
 * Whether both computers can have a call settled without a card: an older caller refuses the rule's
 * reply, and an older target tells its agent the user approved the message.
 */
export function bothSettleByRule(callerDeviceId: string, targetDeviceId: string): boolean {
	return [callerDeviceId, targetDeviceId].every(
		(id) => deviceMachineCapabilities(id)?.relayedByRule === true
	);
}
