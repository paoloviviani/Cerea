/**
 * The coding-agent sessions that some of the caller's chats own, for the question asked when those
 * chats are deleted (`GET /api/v3/agents/started`): the ones they started, and those these started
 * on the same computer. The caller has been checked for coding agents.
 */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { isMachineOnline, MachineLink } from "#lib/server/code/machines.ts";
import { promptRows } from "#lib/server/code/promptAudit.ts";
import { linkOfRow } from "#lib/server/code/ownedSessions.ts";
import { createdAt } from "#lib/server/code/startingChat.ts";
import { toSession } from "#lib/server/code/panel/mappers.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { deviceOwnerKeys, ownerFilterValue, ownerMatch } from "#lib/server/identity/personKey.ts";
import { logger } from "#lib/server/logger.ts";
import type { AgentSessionChat } from "#lib/types/AgentWake.ts";
import type { Session, Workspace } from "#lib/types/machineProtocol.ts";
import {
	chatOfChain,
	sessionMark,
	spawnChain,
	topLevelSessions,
	type SessionMark,
} from "#lib/utils/sessionMark.ts";

/** How long all the computers together may take to answer. */
const LIST_TIMEOUT_MS = 8000;

export type StartedScope = { conversationIds: string[] } | { projectIds: string[] } | { all: true };

export interface StartedSession {
	deviceId: string;
	computer: string;
	sessionId: string;
	title: string;
	workspace?: string;
	/** The one of the asked chats that started it. */
	conversationId: string;
	/** That chat's project. */
	projectId?: string;
	/** As the computer lists it now; absent when it did not. */
	session?: Session;
	/** What it asks of the user, subagents counted (the sidebar's rule). */
	mark?: SessionMark;
	/** Its computer is offline or did not answer: it is deleted when it is back. */
	computerOffline: boolean;
	/** A conversation that was not asked about also sent it a prompt. It is deleted all the same. */
	usedByAnotherConversation: boolean;
}

/** A session one of the chats owns by its own row. */
interface Candidate {
	deviceId: string;
	sessionId: string;
	conversationId: string;
	title: string;
	workspaceId: string;
	workspace: string;
}

const keyOf = (deviceId: string, sessionId: string) => `${deviceId}:${sessionId}`;

export async function startedSessions(
	locals: App.Locals,
	userId: ObjectId,
	scope: StartedScope
): Promise<StartedSession[]> {
	// This is what deleting these chats would delete, so their sub-chats' sessions are among them.
	const named =
		"conversationIds" in scope ? scope.conversationIds.map((id) => new ObjectId(id)) : [];
	const chats = await collections.conversations
		.find({
			...("projectIds" in scope
				? { projectId: { $in: scope.projectIds.map((id) => new ObjectId(id)) } }
				: "conversationIds" in scope
					? { $or: [{ _id: { $in: named } }, { parentConversationId: { $in: named } }] }
					: {}),
			...ownerCondition(locals),
		})
		.project<{ _id: ObjectId; projectId?: ObjectId | null; parentConversationId?: ObjectId }>({
			projectId: 1,
			parentConversationId: 1,
		})
		.toArray();
	if (!chats.length) return [];
	const asked = new Set(chats.map((chat) => String(chat._id)));

	const owner = await ownerFilterValue(userId);
	const devices = await collections.codeDevices
		.find({
			userId: ownerMatch(await deviceOwnerKeys(userId)),
			status: "paired",
			"machine.mode": { $ne: "connectors" },
		})
		.project<{ _id: ObjectId; name: string }>({ name: 1 })
		.toArray();
	if (!devices.length) return [];
	const names = new Map(devices.map((device) => [String(device._id), device.name]));

	const rows = await collections.agentSessionChats
		.find({ userId: owner, deviceId: { $in: [...names.keys()] } })
		.toArray();
	const rowOf = new Map(rows.map((row) => [keyOf(row.deviceId, row.sessionId), row]));
	const candidates = rows.flatMap((row) =>
		row.startedIn && asked.has(String(row.startedIn)) ? [fromRow(row, String(row.startedIn))] : []
	);
	if (!candidates.length) return [];

	const chatOf = (key: string): string | null | undefined => {
		const row = rowOf.get(key);
		return row && linkOfRow(row);
	};

	const deadline = AbortSignal.timeout(LIST_TIMEOUT_MS);
	const byDevice = new Map<string, Candidate[]>();
	for (const candidate of candidates) {
		const known = byDevice.get(candidate.deviceId);
		if (known) known.push(candidate);
		else byDevice.set(candidate.deviceId, [candidate]);
	}
	const perDevice = await Promise.all(
		[...byDevice].map(async ([deviceId, known]) =>
			onComputer(deviceId, names.get(deviceId) ?? "", known, {
				asked,
				chatOf,
				listing: await listingOf(deviceId, deadline),
			})
		)
	);
	const found = perDevice.flat();
	await markShared(locals, owner, asked, rowOf, found);
	const projects = new Map(
		chats.flatMap((chat) =>
			chat.projectId ? [[String(chat._id), String(chat.projectId)] as const] : []
		)
	);
	const parents = new Map(
		chats.flatMap((chat) =>
			chat.parentConversationId
				? [[String(chat._id), String(chat.parentConversationId)] as const]
				: []
		)
	);
	for (const item of found) {
		// The user knows the parent: a sub-chat's session is shown as that chat's.
		item.conversationId = parents.get(item.conversationId) ?? item.conversationId;
		const projectId = projects.get(item.conversationId);
		if (projectId) item.projectId = projectId;
	}
	return found;
}

function fromRow(row: AgentSessionChat, conversationId: string): Candidate {
	const { deviceId, sessionId, title, workspaceId, workspace } = row;
	return { deviceId, sessionId, conversationId, title, workspaceId, workspace };
}

interface Listing {
	sessions: Session[];
	/** A session missing here is not known to be gone. */
	partial: boolean;
	workspaces: Workspace[];
}

/** Undefined when the computer is offline or did not answer in time. */
async function listingOf(deviceId: string, deadline: AbortSignal): Promise<Listing | undefined> {
	if (!isMachineOnline(deviceId)) return undefined;
	const link = new MachineLink(deviceId);
	const late = new Promise<never>((_, reject) => {
		const fail = () => reject(new Error("The computer did not answer in time."));
		if (deadline.aborted) fail();
		else deadline.addEventListener("abort", fail, { once: true });
	});
	try {
		const [list, workspaces] = await Promise.race([
			Promise.all([
				link.sessionList(),
				// Only names: a list without them is still a list.
				link.workspaceList().then(
					(answer) => answer.workspaces,
					() => []
				),
			]),
			late,
		]);
		return {
			sessions: list.sessions,
			partial: list.complete === false || list.fromMemory === true,
			workspaces,
		};
	} catch (err) {
		logger.warn({ err: String(err), deviceId }, "failed to list a computer's sessions");
		return undefined;
	}
}

/** What one computer's candidates are now, with the sessions that they started on it. */
function onComputer(
	deviceId: string,
	computer: string,
	known: Candidate[],
	{
		asked,
		chatOf,
		listing,
	}: {
		asked: Set<string>;
		chatOf: (key: string) => string | null | undefined;
		listing: Listing | undefined;
	}
): StartedSession[] {
	const stored = (candidate: Candidate): StartedSession => ({
		deviceId,
		computer,
		sessionId: candidate.sessionId,
		title: candidate.title,
		...(candidate.workspace ? { workspace: candidate.workspace } : {}),
		conversationId: candidate.conversationId,
		computerOffline: false,
		usedByAnotherConversation: false,
	});
	if (!listing) {
		return known.map((candidate) => ({ ...stored(candidate), computerOffline: true }));
	}

	const sessions = new Map(listing.sessions.map((session) => [session.id, session]));
	const agents = listing.sessions.map(toSession);
	const byId = new Map(agents.map((agent) => [agent.id, agent]));
	const live = (session: Session, conversationId: string, from?: Candidate): StartedSession => {
		const workspace =
			listing.workspaces.find((w) => w.id === session.workspaceId)?.name ||
			(from?.workspaceId === session.workspaceId ? from.workspace : "");
		const mark = sessionMark({
			deviceId,
			sessionId: session.id,
			online: true,
			session: byId.get(session.id),
			agents,
			pending: new Set(),
		});
		return {
			deviceId,
			computer,
			sessionId: session.id,
			title: session.title || from?.title || "",
			...(workspace ? { workspace } : {}),
			conversationId,
			session,
			...(mark ? { mark } : {}),
			computerOffline: false,
			usedByAnotherConversation: false,
		};
	};

	const found: StartedSession[] = [];
	for (const candidate of known) {
		const session = sessions.get(candidate.sessionId);
		// A subagent goes with its session. Missing from a whole list: gone.
		if (session?.parentId) continue;
		if (session) found.push(live(session, candidate.conversationId, candidate));
		else if (listing.partial) found.push(stored(candidate));
	}
	const listed = new Set(known.map((candidate) => candidate.sessionId));
	for (const { id } of topLevelSessions(agents)) {
		const session = sessions.get(id);
		if (!session || listed.has(id)) continue;
		const chat = chatOfChain(spawnChain(deviceId, id, agents), chatOf);
		if (chat !== undefined && asked.has(chat)) found.push(live(session, chat));
	}
	return found;
}

/** Marks what a chat that stays has also sent a prompt to. */
async function markShared(
	locals: App.Locals,
	owner: Awaited<ReturnType<typeof ownerFilterValue>>,
	asked: Set<string>,
	rowOf: Map<string, AgentSessionChat>,
	found: StartedSession[]
): Promise<void> {
	const others = new Map<StartedSession, string[]>();
	for (const item of found) {
		const { deviceId, sessionId } = item;
		const since = await createdAt(owner, deviceId, sessionId);
		const audited = await collections.codeAudit
			.find(promptRows(owner, deviceId, sessionId, since))
			.project<{ conversationId?: string }>({ _id: 0, conversationId: 1 })
			.toArray();
		const last = rowOf.get(keyOf(deviceId, sessionId))?.conversationId;
		const ids = [...audited.map((row) => row.conversationId), last && String(last)].filter(
			(id): id is string => !!id && ObjectId.isValid(id) && !asked.has(id)
		);
		if (ids.length) others.set(item, ids);
	}
	if (!others.size) return;
	const existing = await collections.conversations
		.find({
			_id: { $in: [...new Set([...others.values()].flat())].map((id) => new ObjectId(id)) },
			...ownerCondition(locals),
		})
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	const stays = new Set(existing.map((chat) => String(chat._id)));
	for (const [item, ids] of others) {
		item.usedByAnotherConversation = ids.some((id) => stays.has(id));
	}
}
