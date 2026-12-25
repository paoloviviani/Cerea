import { newestArtifacts, pathTo } from "#lib/server/artifactEdits/branch.ts";
import { withArtifactEdits } from "#lib/server/artifactEdits/rows.ts";
import { ObjectId } from "mongodb";
import { ownerFilterValue, userIdOfOwner, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { collectArtifacts } from "#lib/utils/artifacts.ts";
import { findFileVersion } from "#lib/server/files/conversationFiles.ts";
import { agentVersionId } from "#lib/server/transfer/agentVersionId.ts";
import type { Message } from "#lib/types/Message.ts";
import type { User } from "#lib/types/User.ts";
import {
	SHARE_EXPIRY_DAYS,
	type SharedArtifact,
	type SharedSnapshot,
	type ShareAudience,
	type ViewableShare,
} from "#lib/types/SharedArtifact.ts";
import {
	agentLabel,
	agentSnapshotOf,
	defaultShareType,
	MAX_SHARED_TEXT_BYTES,
	materializeAgentShare,
	ownedAgentVersion,
	shareableType,
	storeAgentBundle,
	type MaterializeOptions,
} from "./agentSource";
import { deleteAgentShares, releaseBundles } from "./agentShares";
import { hashShareToken, newShareToken, SHARE_TOKEN_PATTERN } from "./tokens";
import { sharingEnabled } from "./settings";

/** A text artifact is copied into its link; this keeps a row well under Mongo's 16 MB. */
export { MAX_SHARED_TEXT_BYTES };
export const MAX_ACTIVE_SHARES_PER_USER = 200;

export class ShareError extends Error {
	constructor(
		readonly status: 400 | 403 | 404 | 409 | 413,
		message: string,
		/** Which of the two 409s, for a caller that tells them apart. */
		readonly reason?: "limit"
	) {
		super(message);
	}
}

/**
 * What the caller names to share: a text artifact by identifier, or a stored file by its name and
 * hash, or by the ids the chat's files are listed with.
 */
export type ShareTarget =
	/** `messageId`: the message that made the version, which says which branch counts it. */
	| { kind: "text"; identifier: string; version?: number; messageId?: string }
	| { kind: "file"; name: string; sha256: string }
	| { kind: "version"; fileId: string; versionId: string };

export type ShareStatus = "active" | "expired" | "revoked";

/** One link as the owner and the administrator see it. Never the token. */
export interface ShareListing {
	id: string;
	title: string;
	/** A text artifact's kind ("markdown", "html"...) or a file's MIME type. */
	type: string;
	kind: "text" | "file";
	/** A text artifact's identifier, or a file's name: how the panel finds its link. */
	artifactId: string;
	version?: number;
	/** Absent on the link of a file an agent showed (`source` "agent"). */
	conversationId?: string;
	/** The chat's title, or the computer's name for a file an agent showed (`source` "agent"). */
	conversationTitle: string;
	source: "conversation" | "agent";
	audience: ShareAudience;
	expiresAt: string | null;
	status: ShareStatus;
	views: number;
	createdAt: string;
	updatedAt: string;
	ownerId: string;
	ownerName: string;
}

export function shareStatus(row: SharedArtifact, now = new Date()): ShareStatus {
	if (row.revokedAt) return "revoked";
	if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return "expired";
	return "active";
}

export function toListing(row: SharedArtifact): ShareListing {
	const snapshot = row.snapshot;
	const isFile =
		snapshot.kind === "file" || (snapshot.kind === "agent" && snapshot.type === "file");
	const type =
		snapshot.kind === "file"
			? snapshot.mime
			: isFile
				? (snapshot as { mime: string }).mime
				: snapshot.type;
	return {
		id: row._id.toString(),
		title: snapshot.kind === "file" ? snapshot.name : snapshot.title,
		type,
		kind: isFile ? "file" : "text",
		artifactId: row.artifactId,
		...(snapshot.version !== undefined ? { version: snapshot.version } : {}),
		...(row.conversationId ? { conversationId: row.conversationId.toString() } : {}),
		conversationTitle: row.conversationTitle,
		source: row.agent ? "agent" : "conversation",
		audience: row.audience,
		expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
		status: shareStatus(row),
		views: row.views,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
		ownerId: row.ownerId.toString(),
		ownerName: row.ownerName,
	};
}

export function expiryFromDays(days: number | null | undefined, now = new Date()): Date | null {
	if (days === null || days === undefined) return null;
	if (!(SHARE_EXPIRY_DAYS as readonly number[]).includes(days)) {
		throw new ShareError(400, "Choose 7, 30 or 90 days, or no expiry.");
	}
	return new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
}

function ownerDisplayName(user: Pick<User, "name" | "username">): string {
	return (user.name || user.username || "a user").slice(0, 80);
}

/** Audit events: who, what, when. Never content. */
function audit(event: string, fields: Record<string, unknown>): void {
	logger.info({ audit: "artifact_share", ...fields }, event);
}

/**
 * The frozen snapshot of a target, read from a conversation of the caller's.
 * A text artifact's versions are derived from the conversation's messages, so
 * the chosen version's content is copied; a file is referenced by its hash.
 */
async function snapshotOf(
	ownerId: ObjectId,
	conversationId: ObjectId,
	target: ShareTarget
): Promise<{ snapshot: SharedSnapshot; artifactId: string; conversationTitle: string }> {
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, userId: await ownerFilterValue(ownerId) },
		{
			projection: {
				title: 1,
				messages: { id: 1, from: 1, content: 1, oneVersionPerTurn: 1, ancestors: 1 },
				prunedArtifactVersions: 1,
			},
		}
	);
	if (!conversation) throw new ShareError(404, "No such artifact.");

	if (target.kind === "text") {
		const messages = await withArtifactEdits(
			conversationId,
			conversation.messages as Array<
				Pick<Message, "id" | "from" | "content" | "oneVersionPerTurn" | "ancestors">
			>
		);
		const pruned = new Set(conversation.prunedArtifactVersions ?? []);
		const artifact = target.messageId
			? collectArtifacts(pathTo(messages, target.messageId) ?? [], undefined, pruned).artifacts.get(
					target.identifier
				)
			: newestArtifacts(messages, pruned).get(target.identifier);
		const version =
			target.version === undefined
				? artifact?.versions.at(-1)
				: artifact?.versions[target.version - 1];
		// A number counted on one branch must name a version that message made.
		const elsewhere =
			target.version !== undefined &&
			target.messageId !== undefined &&
			version?.messageId !== target.messageId &&
			version?.branchId !== target.messageId;
		if (!artifact || !version || elsewhere || version.deleted) {
			throw new ShareError(404, "No such artifact.");
		}
		if (Buffer.byteLength(version.content) > MAX_SHARED_TEXT_BYTES) {
			throw new ShareError(413, "This artifact is too large to share.");
		}
		return {
			artifactId: artifact.identifier,
			conversationTitle: conversation.title,
			snapshot: {
				kind: "text",
				type: version.type,
				title: version.title,
				...(version.language ? { language: version.language } : {}),
				version: version.version,
				content: version.content,
			},
		};
	}

	let named: { _id: ObjectId } | { sha256: string; name: string };
	if (target.kind === "version") {
		const found = await findFileVersion({ _id: conversationId }, target.versionId);
		// Only a version a run or a tool made has a row: an attached one is the user's own file.
		const rowId = /^fver_([0-9a-f]{24})$/.exec(target.versionId)?.[1];
		if (!found || found.file.id !== target.fileId || !rowId) {
			throw new ShareError(404, "No such artifact.");
		}
		named = { _id: new ObjectId(rowId) };
	} else {
		named = { sha256: target.sha256, name: target.name };
	}
	const row = await collections.codeExecutionOutputs.findOne({
		conversationId,
		...named,
		// An MCP App's stored page is the card's, never something to share.
		tool: { $ne: "mcp_app" },
	});
	if (!row) throw new ShareError(404, "No such artifact.");
	return {
		artifactId: row.name,
		conversationTitle: conversation.title,
		snapshot: {
			kind: "file",
			name: row.name,
			mime: row.mime,
			size: row.size,
			sha256: row.sha256,
			...(row.version ? { version: row.version } : {}),
		},
	};
}

/** The newest version of the same artifact: a text artifact's last, a file name's current row. */
async function latestTarget(
	row: SharedArtifact & { conversationId: ObjectId },
	messageId?: string
): Promise<ShareTarget> {
	if (row.snapshot.kind === "text") {
		return { kind: "text", identifier: row.artifactId, messageId };
	}
	if (row.snapshot.kind !== "file") throw new ShareError(404, "No such artifact.");
	const [latest] = await collections.codeExecutionOutputs
		.aggregate<{ sha256: string; name: string }>([
			{ $match: { conversationId: row.conversationId, name: row.snapshot.name } },
			{ $addFields: { liveAt: { $ifNull: ["$latestAt", "$createdAt"] } } },
			{ $sort: { liveAt: -1, _id: -1 } },
			{ $limit: 1 },
		])
		.toArray();
	if (!latest) throw new ShareError(404, "That file is no longer stored.");
	return { kind: "file", name: latest.name, sha256: latest.sha256 };
}

/** What a new link is made of, whichever the source: the part both kinds of link share. */
interface NewLink {
	conversationId?: ObjectId;
	conversationTitle: string;
	artifactId: string;
	snapshot: SharedSnapshot;
	agent?: SharedArtifact["agent"];
	audience?: ShareAudience;
	expiryDays?: number | null;
}

/**
 * Insert a link: the expiry, one live link per artifact, the per-user limit, the token, the audit.
 * One mechanism for a chat's artifact and an agent's file (ADR 0150 item 3).
 */
async function insertShare(
	user: Pick<User, "_id" | "name" | "username">,
	input: NewLink
): Promise<{ id: string; token: string; listing: ShareListing }> {
	const now = new Date();
	const expiresAt = expiryFromDays(input.expiryDays, now);

	const active = await collections.sharedArtifacts
		.find({ ownerId: await ownerFilterValue(user._id), revokedAt: null })
		.project<Pick<SharedArtifact, "conversationId" | "artifactId" | "expiresAt">>({
			conversationId: 1,
			artifactId: 1,
			expiresAt: 1,
		})
		.toArray();
	const live = active.filter((r) => !r.expiresAt || r.expiresAt.getTime() > now.getTime());
	if (
		live.some(
			(r) =>
				r.artifactId === input.artifactId &&
				(r.conversationId?.toString() ?? null) === (input.conversationId?.toString() ?? null)
		)
	) {
		throw new ShareError(409, "This artifact already has a link.");
	}
	if (live.length >= MAX_ACTIVE_SHARES_PER_USER) {
		throw new ShareError(
			409,
			"You have reached the limit of shared links. Revoke some first.",
			"limit"
		);
	}

	const token = newShareToken();
	const row: SharedArtifact = {
		_id: new ObjectId(),
		tokenHash: hashShareToken(token),
		ownerId: await writeOwnerKey(user._id),
		ownerName: ownerDisplayName(user),
		...(input.conversationId ? { conversationId: input.conversationId } : {}),
		conversationTitle: input.conversationTitle,
		artifactId: input.artifactId,
		...(input.agent ? { agent: input.agent } : {}),
		snapshot: input.snapshot,
		audience: input.audience ?? "signed_in",
		expiresAt,
		revokedAt: null,
		views: 0,
		createdAt: now,
		updatedAt: now,
	};
	await collections.sharedArtifacts.insertOne(row);
	audit("artifact_share_created", {
		share: row._id.toString(),
		user: user._id.toString(),
		...(input.conversationId ? { conversation: input.conversationId.toString() } : {}),
		artifact: input.artifactId,
		audience: row.audience,
		expires: expiresAt?.toISOString() ?? null,
	});
	return { id: row._id.toString(), token, listing: toListing(row) };
}

export async function createShare(
	user: Pick<User, "_id" | "name" | "username">,
	input: {
		conversationId: ObjectId;
		target: ShareTarget;
		audience?: ShareAudience;
		expiryDays?: number | null;
	}
): Promise<{ id: string; token: string; listing: ShareListing }> {
	if (!(await sharingEnabled())) throw new ShareError(403, "Sharing is turned off.");
	const { snapshot, artifactId, conversationTitle } = await snapshotOf(
		user._id,
		input.conversationId,
		input.target
	);
	return insertShare(user, {
		conversationId: input.conversationId,
		conversationTitle,
		artifactId,
		snapshot,
		audience: input.audience,
		expiryDays: input.expiryDays,
	});
}

/**
 * A link to one version of a file an agent showed and Cerea kept a copy of (ADR 0150 item 3).
 * Only the owner's own copy of an agent session's file, at a version that exists; the link
 * pins that version, as a chat link pins one. Same switch, limits, audiences and viewer.
 */
export async function createAgentShare(
	user: Pick<User, "_id" | "name" | "username">,
	input: {
		fileId: ObjectId;
		/** One of the two names the version. */
		sha256?: string;
		versionId?: string;
		/** Absent: what the path opens as. */
		type?: string;
		audience?: ShareAudience;
		expiryDays?: number | null;
	}
): Promise<{ id: string; token: string; listing: ShareListing }> {
	if (!(await sharingEnabled())) throw new ShareError(403, "Sharing is turned off.");
	const { versionId } = input;
	const found = await ownedAgentVersion(user._id, input.fileId, input);
	if (!found) throw new ShareError(404, "No such artifact.");
	const { file, version } = found;
	const type = shareableType(file.path, input.type ?? defaultShareType(file.path));
	if (!type) throw new ShareError(404, "No such artifact.");
	if (type !== "file" && version.size > MAX_SHARED_TEXT_BYTES) {
		throw new ShareError(413, "This artifact is too large to share.");
	}
	const number = file.versions.indexOf(version) + 1;
	const made = await insertShare(user, {
		conversationTitle: await agentLabel(user._id, file),
		artifactId: file._id.toHexString(),
		agent: { fileId: file._id, ...(versionId ? { versionId } : {}) },
		snapshot: agentSnapshotOf(file, version, type, number),
		audience: input.audience,
		expiryDays: input.expiryDays,
	});
	const shareId = new ObjectId(made.id);
	// A page is bundled once, now, off the request path; a view serves the stored result.
	const bundle = await storeAgentBundle(user._id, file, version, type);
	if (bundle) {
		const { matchedCount } = await collections.sharedArtifacts.updateOne(
			{ _id: shareId },
			{ $set: { "agent.bundleSha256": bundle } }
		);
		if (matchedCount === 0) await releaseBundles(user._id, [bundle]);
	}
	// The version may have been deleted while the link was being made (the delete paths delete the
	// links they can see, and this one may not have been there yet): a link needs its version.
	if (!(await ownedAgentVersion(user._id, file._id, { sha256: version.sha256, versionId }))) {
		await deleteAgentShares(
			user._id,
			[file._id],
			versionId ? undefined : [version.sha256],
			versionId ? [versionId] : undefined
		);
		throw new ShareError(404, "No such artifact.");
	}
	return made;
}

export interface ShareChanges {
	audience?: ShareAudience;
	/** 7, 30, 90, or null for never; counted from now. */
	expiryDays?: number | null;
	/** Point the link at the artifact's latest version. */
	toLatest?: boolean;
	/** With `toLatest`, a text artifact's: the message that made the latest version of its branch. */
	messageId?: string;
	/** Mint a new token and retire the old one (the only way to see a link again). */
	rotate?: boolean;
}

export async function updateShare(
	user: Pick<User, "_id">,
	id: ObjectId,
	changes: ShareChanges
): Promise<{ listing: ShareListing; token?: string }> {
	if (!(await sharingEnabled())) throw new ShareError(403, "Sharing is turned off.");
	const row = await collections.sharedArtifacts.findOne({
		_id: id,
		ownerId: await ownerFilterValue(user._id),
	});
	if (!row || row.revokedAt) throw new ShareError(404, "No such link.");

	const now = new Date();
	const set: Partial<SharedArtifact> = { updatedAt: now };
	const touched: string[] = [];
	let staleBundle: string | undefined;
	if (changes.audience !== undefined && changes.audience !== row.audience) {
		set.audience = changes.audience;
		touched.push("audience");
		// Each audience has its own address (signed-in links live on the app's path, anyone's
		// on the share host), and the token is only known when made: a new one gives the new URL.
		changes = { ...changes, rotate: true };
	}
	if (changes.expiryDays !== undefined) {
		set.expiresAt = expiryFromDays(changes.expiryDays, now);
		touched.push("expiry");
	}
	if (changes.toLatest) {
		if (row.agent) {
			// The file's newest copy: gone (a deleted file) is a 404, as a chat file with no row is.
			const file = await collections.fileRegistry.findOne({
				_id: row.agent.fileId,
				userId: await ownerFilterValue(row.ownerId),
			});
			const latest = file?.versions.at(-1);
			if (!file || file.scope.kind !== "agentSession" || !latest || row.snapshot.kind !== "agent")
				throw new ShareError(404, "That file is no longer stored.");
			if (row.snapshot.type !== "file" && latest.size > MAX_SHARED_TEXT_BYTES)
				throw new ShareError(413, "This artifact is too large to share.");
			set.snapshot = agentSnapshotOf(file, latest, row.snapshot.type, file.versions.length);
			// The new version's page, bundled now; the old bundle is released after the move.
			const bundle = await storeAgentBundle(row.ownerId, file, latest, row.snapshot.type);
			set.agent = {
				fileId: row.agent.fileId,
				versionId: agentVersionId(latest),
				...(bundle ? { bundleSha256: bundle } : {}),
			};
			staleBundle = row.agent.bundleSha256 !== bundle ? row.agent.bundleSha256 : undefined;
		} else if (row.conversationId) {
			// Conversations are still keyed by Cerea user id (ADR 0161 step 1, not done for them yet).
			const ownerUserId = await userIdOfOwner(row.ownerId);
			if (!ownerUserId) throw new ShareError(404, "No such artifact.");
			const { snapshot, artifactId } = await snapshotOf(
				ownerUserId,
				row.conversationId,
				await latestTarget({ ...row, conversationId: row.conversationId }, changes.messageId)
			);
			if (artifactId !== row.artifactId) throw new ShareError(404, "No such artifact.");
			set.snapshot = snapshot;
		} else throw new ShareError(404, "No such artifact.");
		touched.push("version");
	}
	let token: string | undefined;
	if (changes.rotate) {
		token = newShareToken();
		set.tokenHash = hashShareToken(token);
		touched.push("token");
	}
	await collections.sharedArtifacts.updateOne({ _id: row._id }, { $set: set });
	await releaseBundles(row.ownerId, [staleBundle]);
	const next = { ...row, ...set } as SharedArtifact;
	audit("artifact_share_updated", {
		share: row._id.toString(),
		user: user._id.toString(),
		changed: touched,
	});
	return { listing: toListing(next), ...(token ? { token } : {}) };
}

/** Revoke one link: the owner's own, or any when `asAdmin`. A revoked link stays as a tombstone. */
export async function revokeShare(
	actor: { id: ObjectId; admin?: boolean },
	id: ObjectId
): Promise<boolean> {
	const filter = actor.admin ? { _id: id } : { _id: id, ownerId: await ownerFilterValue(actor.id) };
	const now = new Date();
	const res = await collections.sharedArtifacts.updateOne(
		{ ...filter, revokedAt: null },
		{ $set: { revokedAt: now, updatedAt: now } }
	);
	if (res.modifiedCount === 0) return false;
	// A revoked link stays as a tombstone but serves nothing: its bundled page goes.
	const revoked = await collections.sharedArtifacts.findOneAndUpdate(
		{ _id: id },
		{ $unset: { "agent.bundleSha256": "" } },
		{ returnDocument: "before", projection: { ownerId: 1, "agent.bundleSha256": 1 } }
	);
	await releaseBundles(revoked?.ownerId ?? actor.id, [revoked?.agent?.bundleSha256]);
	audit("artifact_share_revoked", {
		share: id.toString(),
		by: actor.id.toString(),
		admin: Boolean(actor.admin),
	});
	return true;
}

export async function listOwnShares(ownerId: ObjectId): Promise<ShareListing[]> {
	const rows = await collections.sharedArtifacts
		.find({ ownerId: await ownerFilterValue(ownerId) })
		.sort({ createdAt: -1 })
		.limit(500)
		.toArray();
	return rows.map(toListing);
}

export async function listAllShares(limit = 500): Promise<ShareListing[]> {
	const rows = await collections.sharedArtifacts
		.find({})
		.sort({ createdAt: -1 })
		.limit(limit)
		.toArray();
	return rows.map(toListing);
}

/**
 * The live link a token names, or null for an unknown, revoked or expired token,
 * and for every token while sharing is off (the rows stay, they just do not
 * resolve). All four answer alike, so a response never says which.
 */
export async function findActiveShare(token: string): Promise<SharedArtifact | null> {
	if (!SHARE_TOKEN_PATTERN.test(token)) return null;
	if (!(await sharingEnabled())) return null;
	const row = await collections.sharedArtifacts.findOne({ tokenHash: hashShareToken(token) });
	if (!row || shareStatus(row) !== "active") return null;
	return row;
}

/**
 * What a viewer is served for a link: for the link of an agent's file the version looked up again
 * under its owner (and the page it was bundled to), for a chat's the row itself. Null when the
 * version, file, session or account is gone, or agents are off: the same 404 as an unknown link,
 * never a distinct answer. It does the reads, so a route checks who may see the link
 * (`accessFor`, which needs only the row `findActiveShare` returns) first.
 */
export async function viewableOf(
	row: SharedArtifact,
	options: MaterializeOptions = {}
): Promise<ViewableShare | null> {
	if (row.snapshot.kind === "agent") return materializeAgentShare(row, options);
	return row as ViewableShare;
}

/** `findActiveShare` then `viewableOf`, with the content: for callers with no access check to put between. */
export async function findViewableShare(
	token: string,
	options: MaterializeOptions = {}
): Promise<ViewableShare | null> {
	const row = await findActiveShare(token);
	return row ? viewableOf(row, options) : null;
}

const seenToday = new Map<string, number>();

/** Counts a view, roughly once per viewer per day: an in-process memory, so not exact. */
export async function countShareView(
	row: Pick<SharedArtifact, "_id">,
	viewer: string,
	now = new Date()
): Promise<void> {
	const day = Math.floor(now.getTime() / 86_400_000);
	const key = `${row._id.toString()}:${viewer}`;
	if (seenToday.get(key) === day) return;
	if (seenToday.size > 50_000) seenToday.clear();
	seenToday.set(key, day);
	await collections.sharedArtifacts.updateOne({ _id: row._id }, { $inc: { views: 1 } });
	audit("artifact_share_viewed", { share: row._id.toString() });
}

/** A deleted conversation takes its links with it. */
export async function deleteConversationSharedArtifacts(
	conversationId: ObjectId | ObjectId[]
): Promise<void> {
	const ids = Array.isArray(conversationId) ? conversationId : [conversationId];
	if (ids.length === 0) return;
	const rows = await collections.sharedArtifacts
		.find({ conversationId: { $in: ids } })
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	if (rows.length === 0) return;
	await collections.sharedArtifacts.deleteMany({ _id: { $in: rows.map((r) => r._id) } });
	audit("artifact_share_deleted", { shares: rows.length, reason: "conversation_deleted" });
}
