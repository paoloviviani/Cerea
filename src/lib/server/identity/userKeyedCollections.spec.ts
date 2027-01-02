import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";

import { collections, Database, ready } from "#lib/server/database.ts";
import {
	type EraseContext,
	previewErasureCounts,
	USER_KEYED_COLLECTIONS,
} from "./userKeyedCollections";
import { findBlobs, putBlob, removeBlobs } from "#lib/server/blobs/testing.ts";
// The merge's keep-target and rename rules act on a duplicate key: without the unique index, which
// `database.ts` builds without awaiting, a merge moves the row and the spec fails.
import { indexesReady } from "./restPersonKey.indexes.ts";

const NO_CONVERSATIONS: EraseContext = { conversationIds: [] };

/**
 * Every collection `database.ts` declares, by name, with whether it carries
 * an owner- or conversation-shaped field — kept here rather than derived by
 * reflection, since nothing at runtime can read a TypeScript interface back.
 * Adding a collection means updating this roster by hand; the point of the
 * tests below is that doing so is the *only* way to keep them green, so a
 * forgotten collection fails loudly here rather than silently missing a
 * merge or an erasure. Every one of these is registered now — none is
 * exempt (ADR 0093 review: several TTL-bound collections hold user content
 * and got their own entries instead).
 */
const ALL_COLLECTIONS: Record<string, boolean> = {
	conversations: true,
	projects: true,
	skills: true,
	customModels: true, // a person's own named model variants; owner-keyed like settings
	memories: true,
	projectMemories: true, // authored by a user; erased with the owning project
	toolRuns: true, // the Tools history: owner-keyed; moves on a merge like a conversation, erased with the account (files keyed tool:<id>, see bucket:toolRunFiles)
	projectDocuments: true, // added by a user; erased (rows and stored files) with the owning project
	vectorStores: true,
	knowledgeDocuments: true, // indirect: via storeId -> vectorStores.ownerId
	knowledgeConfig: false,
	knowledgeConfigHistory: false,
	imageConfig: false, // the deployment's image model choice and approval switch, not user content
	chatToolAutoConfig: false, // the deployment's chat Auto choice (ADR 0147), not user content
	voiceConfig: false, // the deployment's transcription model choice, not user content
	mcpConnectors: true,
	connectorSwitches: true, // a person's own connector on/off switches; owner-keyed, one row each
	connectorModes: false, // the deployment's own connector modes, not user content
	sharedArtifacts: true, // a person's public artifact links (ADR 0120); owner-keyed, reassigned on merge, erased with the account
	shareSettings: false, // the deployment's one sharing switch, not user content
	mcpTokens: true,
	appSignIns: true, // native apps' sign-ins (ADR 0169); owner-keyed, ended on merge and erased with the account
	appSignInRequests: true, // consent pages and one-time codes of those; dropped on merge, erased with the account
	mcpOauthPending: true,
	localConnectorOauth: true, // a local connector's sign-in in flight; deleted on merge, erased with the account
	withheldDownloadTokens: true, // one-time withheld-file links; owner is a string id; deleted on merge, erased with the account
	codeDevices: true,
	codeAppPairings: true, // the desktop app's ten-minute pairing expectation (appPairing.ts); userId; dropped on merge, erased with the account
	codePairingCodes: true, // one-time pairing codes (pairingCodes.ts), by hash; userId; dropped on merge, erased with the account
	cloudEnvironments: true, // a person's hosted agent environment (ADR 0130); the stray's is dropped on a merge, erased with the account
	cloudEnvTokens: true, // the short-lived access tokens handed to it; owner-keyed, expire by TTL
	cloudRemovals: false, // machines still to remove for erased or merged accounts: environment id and the manager's owner string; must survive the erasure that writes it
	codeAudit: true,
	codeRelayTickets: true, // a relayed-coordination approval in flight (ADR 0121); owner-keyed, deleted on merge, erased with the account
	codeRelayLedger: true, // hop and depth of sessions on a person's computers, 24 hours; deleted on merge, erased with the account
	codeRelayEvents: true, // counters of relayed calls and cards, two hours; deleted on merge, erased with the account
	codeSessionConnectors: true, // which connectors a coding session may use; owner-keyed, merged and erased with the account
	codeRunTokens: true, // ten-minute bearers of an agent session's run tools (ADR 0166); dropped on merge, erased with the account
	codeReviewMarks: true, // Keep and Revert marks of the /code change review; owner-keyed, deleted with the session, merged and erased with the account
	codeMessageOrigins: true, // which kind of sender wrote each prompt sent to a coding-agent session (ADR 0156), never the text; owner-keyed, deleted with the session, 90 days, merged and erased with the account
	codeApprovals: true, // commands the user allowed on a coding-agent session's cards (ADR 0156); owner-keyed, deleted with the session, 90 days, merged and erased with the account
	schedules: true, // a person's scheduled actions; owner-keyed, erased and merged with the account
	agentReviewLog: true, // what the reviewer decided for a person's machines; owner-keyed, 90 days
	agentReviewUserSettings: true, // one document per account (ADR 0109); the target's survives a merge
	agentReviewConfig: false, // the deployment's auto-approval settings, not user content
	scheduleCounts: true, // the per-user schedule cap counter, _id is the user; rebuilt on merge, dropped with the schedules
	scheduleRuns: true, // one row per occurrence considered: the record of what a schedule did
	scheduleStepRestores: true, // what a scheduled run has still to put back on a reused session; owner-keyed, 90 days, merged and erased with the account
	agentSessionRemovals: true, // sessions of deleted chats still to be deleted; owner-keyed, merged and erased with the account
	agentSessionChats: true, // which chats started and last prompted a coding-agent session (ADR 0106); owner-keyed, merged and erased with the account
	fileRegistry: true, // ADR 0152: kept files by owner, scope and path; merged with folding, erased with the owner's content-addressed blobs
	fileScopeUsage: true, // ADR 0152: a session's copy counters (the caller's caps); owner-keyed, dropped on merge, erased with the account
	agentScopeMissing: true, // ADR 0150 item 3: the clock of the 7-day sweep of agent sessions gone from their computer; owner-keyed, dropped on merge, erased with the account
	transferTickets: true, // ADR 0152: short-lived transfer tickets and staged-upload state; owner-keyed, deleted on merge, erased with the account
	transferChunks: true, // ADR 0152: staged bytes of an open upload; owner-keyed, deleted on merge, erased with the account
	subChatRuns: true, // work handed to sub-chats (ADR 0174); owner-keyed, merged and erased with the account
	backgroundTasks: true, // a chat's background sub-agents and their threads (ADR 0143); owner-keyed, merged and erased with the account
	chatWakes: true, // the queue of chat pick-ups after an agent session ends; owner-keyed, merged and erased with the account
	scheduleGrants: true, // a person's background OIDC grant for scheduled chats; owner-keyed, dropped on merge, revoked and erased with the account
	pushSubscriptions: true, // the browsers a person turned Web Push on for; owner-keyed
	conversationStats: false,
	abortedGenerations: true, // conversation-keyed, no owner field of its own
	generations: true,
	generationEvents: true, // conversation-keyed, no owner field of its own
	turnStates: true,
	mcpElicitations: true, // conversation-keyed, no owner field of its own
	parkedCalls: true,
	messageSendClaims: true, // conversation-keyed, no owner field of its own
	waitingMessages: true,
	nestedAgentCalls: true, // conversation-keyed, no owner field of its own
	subAgentTranscripts: true, // conversation-keyed, no owner field of its own
	subAgentRuns: true, // conversation-keyed (a paused helper's loop, ADR 0147); userId is only the identity a resume acts as
	settings: true,
	users: false, // the account itself, not user-keyed content
	sessions: true,
	messageEvents: true,
	codeExecutionOutputs: true,
	liveDocuments: true, // working copies of Office files; userId and conversationId
	codeRunFiles: true, // conversation-keyed, no owner field of its own
	artifactEdits: true, // conversation-keyed, no owner field of its own
	artifactEditors: true, // conversation-keyed, short-lived (TTL)
	webFetchCache: true, // text web_fetch extracted; userId and conversationId
	migrationResults: false,
	personKeyMigration: false, // the person-key re-key's own progress record (ADR 0161), not user content
	semaphores: false,
	config: false,
	erasures: false, // the erasure bookkeeping itself, not user content
};

describe("USER_KEYED_COLLECTIONS guard", () => {
	beforeAll(async () => {
		await ready;
	});

	it("has no name known to database.ts left unaccounted for", () => {
		const runtimeNames = Object.keys(collections).filter(
			(name) => name !== "blobStore" // files: the bucket: entries above cover them
		);
		const missing = runtimeNames.filter((name) => !(name in ALL_COLLECTIONS));
		expect(missing, "a collection in database.ts has no roster entry here").toEqual([]);
	});

	it("registers every collection that carries an owner or conversation-keyed field", () => {
		const registered = new Set(USER_KEYED_COLLECTIONS.map((e) => e.name));
		const forgotten = Object.entries(ALL_COLLECTIONS)
			.filter(([, needsRule]) => needsRule)
			.map(([name]) => name)
			.filter((name) => !registered.has(name));
		expect(forgotten, "a collection needs a registry entry and has none").toEqual([]);
	});

	it("gives every entry both an explicit merge rule and an explicit erase rule", () => {
		for (const entry of USER_KEYED_COLLECTIONS) {
			expect(entry.mergeRule, `${entry.name} has no mergeRule`).toBeTruthy();
			expect(entry.eraseRule, `${entry.name} has no eraseRule`).toBeTruthy();
		}
	});

	it("has no duplicate entry names", () => {
		const names = USER_KEYED_COLLECTIONS.map((e) => e.name);
		expect(new Set(names).size).toBe(names.length);
	});

	it("gives every by-owner(-or-conversation) entry an ownerField, and every custom entry a count()", () => {
		for (const entry of USER_KEYED_COLLECTIONS) {
			if (entry.eraseRule === "by-owner" || entry.eraseRule === "by-owner-or-conversation") {
				expect(entry.ownerField, `${entry.name} needs an ownerField`).toBeTruthy();
			}
			if (entry.eraseRule === "custom") {
				expect(entry.count, `${entry.name} needs its own count()`).toBeTypeOf("function");
			}
		}
	});
});

describe("agentScopeMissing (the sweep's clock)", () => {
	beforeAll(async () => {
		await ready;
	});

	const row = (userId: ObjectId, sessionId: string) => ({
		_id: new ObjectId(),
		userId,
		scope: { kind: "agentSession" as const, deviceId: "d1", sessionId },
		scopeKey: `agent:d1:${sessionId}`,
		missingSince: new Date(),
	});

	it("is dropped from the stray on a merge (the clock starts over) and erased with the account", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.agentScopeMissing.insertMany([row(stray, "s1"), row(target, "s2")]);
		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "agentScopeMissing");
		if (!entry) throw new Error("agentScopeMissing must be registered");
		expect(entry.mergeRule).toBe("delete-stray");
		expect(entry.eraseRule).toBe("by-owner");
		await entry.merge(stray, target);
		expect(await collections.agentScopeMissing.countDocuments({ userId: stray })).toBe(0);
		expect(await collections.agentScopeMissing.countDocuments({ userId: target })).toBe(1);
		await entry.erase(target, NO_CONVERSATIONS);
		expect(await collections.agentScopeMissing.countDocuments({ userId: target })).toBe(0);
	});
});

describe("reassignWithUniqueConflict (mcpTokens, codeDevices: keep the target's)", () => {
	beforeAll(async () => {
		await ready;
		await indexesReady("mcpTokens", "connectorId_1_userId_1");
		await indexesReady("codeDevices", "userId_1_machineId_1");
	});

	it("mcpTokens: keeps the target's row and drops the stray's on a unique-index collision", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		const connectorId = new ObjectId();
		await collections.mcpConnectors.deleteMany({ _id: connectorId });
		await collections.mcpTokens.deleteMany({ connectorId });
		await collections.mcpTokens.insertMany([
			{
				_id: new ObjectId(),
				connectorId,
				userId: stray,
				accessTokenSealed: "stray-token",
			} as never,
			{
				_id: new ObjectId(),
				connectorId,
				userId: target,
				accessTokenSealed: "target-token",
			} as never,
		]);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "mcpTokens");
		if (!entry) throw new Error("mcpTokens must be registered");
		const moved = await entry.merge(stray, target);
		expect(moved).toBe(0);

		const remaining = await collections.mcpTokens.find({ connectorId }).toArray();
		expect(remaining).toHaveLength(1);
		expect(String(remaining[0].userId)).toBe(String(target));
		expect((remaining[0] as unknown as { accessTokenSealed: string }).accessTokenSealed).toBe(
			"target-token"
		);

		await collections.mcpTokens.deleteMany({ connectorId });
	});

	it("mcpTokens: moves the stray's row when there is no collision", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		const connectorId = new ObjectId();
		await collections.mcpTokens.insertOne({
			_id: new ObjectId(),
			connectorId,
			userId: stray,
			accessTokenSealed: "stray-token",
		} as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "mcpTokens");
		if (!entry) throw new Error("mcpTokens must be registered");
		const moved = await entry.merge(stray, target);
		expect(moved).toBe(1);

		const row = await collections.mcpTokens.findOne({ connectorId });
		expect(String(row?.userId)).toBe(String(target));

		await collections.mcpTokens.deleteMany({ connectorId });
	});

	it("codeDevices: keeps the target's row and drops the stray's on a unique-index collision", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		const machineId = `machine-${new ObjectId().toString()}`;
		const deviceDoc = (userId: ObjectId, suffix: string) => ({
			_id: new ObjectId(),
			userId,
			machineId,
			name: `laptop-${suffix}`,
			status: "paired",
			sub: "sub",
			iss: "iss",
			backends: [],
			policy: {},
			credentialState: "ok",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await collections.codeDevices.insertMany([
			deviceDoc(stray, "stray"),
			deviceDoc(target, "target"),
		] as never);

		// try/finally: a would-be-duplicate (userId, machineId) pair left
		// behind by a failed assertion here would otherwise permanently block
		// this collection's own unique index from ever building on this
		// container — the same index the test exists to prove.
		try {
			const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "codeDevices");
			if (!entry) throw new Error("codeDevices must be registered");
			const moved = await entry.merge(stray, target);
			expect(moved).toBe(0);

			const remaining = await collections.codeDevices.find({ machineId }).toArray();
			expect(remaining).toHaveLength(1);
			expect(String(remaining[0].userId)).toBe(String(target));
			expect(remaining[0].name).toBe("laptop-target");
		} finally {
			await collections.codeDevices.deleteMany({ machineId });
		}
	});
});

describe("reassignWithRenameOnConflict (skills: rename, never drop)", () => {
	beforeAll(async () => {
		await ready;
		await indexesReady("skills", "scope_1_userId_1_name_1");
	});

	function skillDoc(userId: ObjectId, name: string) {
		return {
			_id: new ObjectId(),
			userId,
			scope: "user" as const,
			name,
			description: "d",
			content: "c",
			enabled: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		};
	}

	it("renames the stray's skill until the name is unique, then reassigns it", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.skills.insertMany([
			skillDoc(stray, "notes"),
			skillDoc(target, "notes"),
		] as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "skills");
		if (!entry) throw new Error("skills must be registered");
		const moved = await entry.merge(stray, target);
		expect(moved).toBe(1);

		const rows = await collections.skills.find({ userId: target, scope: "user" }).toArray();
		const names = rows.map((r) => r.name).sort();
		expect(names).toEqual(["notes", "notes (merged)"]);

		await collections.skills.deleteMany({ userId: { $in: [stray, target] } });
	});

	it("escalates the suffix across more than one collision", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.skills.insertMany([
			skillDoc(stray, "notes"),
			skillDoc(target, "notes"),
			skillDoc(target, "notes (merged)"),
		] as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "skills");
		if (!entry) throw new Error("skills must be registered");
		await entry.merge(stray, target);

		const rows = await collections.skills.find({ userId: target, scope: "user" }).toArray();
		const names = rows.map((r) => r.name).sort();
		expect(names).toEqual(["notes", "notes (merged 2)", "notes (merged)"]);

		await collections.skills.deleteMany({ userId: { $in: [stray, target] } });
	});

	it("moves the stray's skill unrenamed when there is no collision", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.skills.insertOne(skillDoc(stray, "recipes") as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "skills");
		if (!entry) throw new Error("skills must be registered");
		await entry.merge(stray, target);

		const row = await collections.skills.findOne({ userId: target, scope: "user" });
		expect(row?.name).toBe("recipes");

		await collections.skills.deleteMany({ userId: { $in: [stray, target] } });
	});
});

describe("customModels: merge renames, erase removes", () => {
	beforeAll(async () => {
		await ready;
		await indexesReady("customModels", "userId_1_nameKey_1");
	});

	function customModel(userId: ObjectId, name: string) {
		return {
			_id: new ObjectId(),
			userId,
			name,
			nameKey: name.toLowerCase(),
			baseModelId: "test-org/test-model",
			systemPrompt: "p",
			createdAt: new Date(),
			updatedAt: new Date(),
		};
	}

	it("renames a stray's model whose name the target already has, moving name and key together", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.customModels.insertMany([
			customModel(stray, "Helper"),
			customModel(target, "helper"),
		]);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "customModels");
		if (!entry) throw new Error("customModels must be registered");
		expect(await entry.merge(stray, target)).toBe(1);

		const rows = await collections.customModels.find({ userId: target }).toArray();
		expect(rows.map((r) => r.nameKey).sort()).toEqual(["helper", "helper (merged)"]);
		await collections.customModels.deleteMany({ userId: { $in: [stray, target] } });
	});

	it("erases only the erased person's models", async () => {
		const gone = new ObjectId();
		const kept = new ObjectId();
		await collections.customModels.insertMany([customModel(gone, "A"), customModel(kept, "A")]);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "customModels");
		if (!entry) throw new Error("customModels must be registered");
		expect(await entry.erase(gone, NO_CONVERSATIONS)).toBe(1);

		expect(await collections.customModels.countDocuments({ userId: gone })).toBe(0);
		expect(await collections.customModels.countDocuments({ userId: kept })).toBe(1);
		await collections.customModels.deleteMany({ userId: kept });
	});
});

describe("schedules and scheduleRuns: a schedule goes with its person", () => {
	beforeAll(async () => {
		await ready;
	});

	const schedule = (userId: ObjectId) => ({
		_id: new ObjectId(),
		userId,
		kind: "agent" as const,
		name: "Nightly",
		target: {},
		prompt: "p",
		recurrence: { type: "daily" as const, at: "02:00" },
		timezone: "UTC",
		anchorAt: new Date(),
		enabled: true,
		nextRunAt: new Date(),
		consecutiveFailures: 0,
		firedCount: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	const run = (userId: ObjectId, scheduleId: ObjectId) => ({
		_id: new ObjectId(),
		scheduleId,
		userId,
		kind: "agent" as const,
		scheduledFor: new Date(),
		firedAt: new Date(),
		status: "sent" as const,
		trigger: "schedule" as const,
		scheduleName: "Nightly",
	});

	it("erases only the erased person's schedules and their run rows", async () => {
		const gone = new ObjectId();
		const kept = new ObjectId();
		const goneSchedule = schedule(gone);
		const keptSchedule = schedule(kept);
		await collections.schedules.insertMany([goneSchedule, keptSchedule]);
		await collections.scheduleRuns.insertMany([
			run(gone, goneSchedule._id),
			run(kept, keptSchedule._id),
		]);

		const schedulesEntry = USER_KEYED_COLLECTIONS.find((e) => e.name === "schedules");
		const runsEntry = USER_KEYED_COLLECTIONS.find((e) => e.name === "scheduleRuns");
		if (!schedulesEntry || !runsEntry) throw new Error("both must be registered");
		expect(await schedulesEntry.erase(gone, NO_CONVERSATIONS)).toBe(1);
		expect(await runsEntry.erase(gone, NO_CONVERSATIONS)).toBe(1);

		expect(await collections.schedules.countDocuments({ userId: gone })).toBe(0);
		expect(await collections.scheduleRuns.countDocuments({ userId: gone })).toBe(0);
		expect(await collections.schedules.countDocuments({ userId: kept })).toBe(1);
		expect(await collections.scheduleRuns.countDocuments({ userId: kept })).toBe(1);
		await collections.schedules.deleteMany({ userId: kept });
		await collections.scheduleRuns.deleteMany({ userId: kept });
	});

	it("drops the cap counter with the account, and drops both counters on a merge", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.schedules.insertMany([schedule(stray), schedule(stray), schedule(target)]);
		await collections.scheduleCounts.insertMany([
			{ _id: stray, count: 2 },
			{ _id: target, count: 1 },
		]);
		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "schedules");
		if (!entry) throw new Error("schedules must be registered");
		await entry.merge(stray, target);
		expect(await collections.scheduleCounts.findOne({ _id: stray })).toBeNull();
		// Both dropped: the next create reseeds the target's from its three rows.
		expect(await collections.scheduleCounts.findOne({ _id: target })).toBeNull();
		await collections.scheduleCounts.insertOne({ _id: target, count: 3 });
		const countsEntry = USER_KEYED_COLLECTIONS.find((e) => e.name === "scheduleCounts");
		if (!countsEntry) throw new Error("scheduleCounts must be registered");
		await entry.erase(target, NO_CONVERSATIONS);
		await countsEntry.erase(target, NO_CONVERSATIONS);
		expect(await collections.scheduleCounts.findOne({ _id: target })).toBeNull();
		await collections.scheduleRuns.deleteMany({});
	});

	it("moves a stray's schedules and runs onto the target on a merge", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		const row = schedule(stray);
		await collections.schedules.insertOne(row);
		await collections.scheduleRuns.insertOne(run(stray, row._id));

		for (const name of ["schedules", "scheduleRuns"]) {
			const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === name);
			if (!entry) throw new Error(`${name} must be registered`);
			expect(await entry.merge(stray, target)).toBe(1);
		}
		expect(await collections.schedules.countDocuments({ userId: target })).toBe(1);
		expect(await collections.scheduleRuns.countDocuments({ userId: target })).toBe(1);
		expect(await collections.schedules.countDocuments({ userId: stray })).toBe(0);
		await collections.schedules.deleteMany({ userId: target });
		await collections.scheduleRuns.deleteMany({ userId: target });
	});
});

describe("the conversation-keyed entries (by-conversation erase)", () => {
	beforeAll(async () => {
		await ready;
	});

	it("generationEvents: erases by conversation id, follows on merge", async () => {
		const conversationId = new ObjectId();
		const otherConversationId = new ObjectId();
		await collections.generationEvents.insertMany([
			{
				_id: new ObjectId(),
				generationId: "g1",
				conversationId,
				messageId: "m1",
				seq: 1,
				event: { type: "stream", token: "hi" } as never,
				createdAt: new Date(),
			},
			{
				_id: new ObjectId(),
				generationId: "g2",
				conversationId: otherConversationId,
				messageId: "m1",
				seq: 1,
				event: { type: "stream", token: "hi" } as never,
				createdAt: new Date(),
			},
		] as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "generationEvents");
		if (!entry) throw new Error("generationEvents must be registered");
		expect(await entry.merge(new ObjectId(), new ObjectId())).toBe(0);
		const erased = await entry.erase(new ObjectId(), { conversationIds: [conversationId] });
		expect(erased).toBe(1);

		expect(await collections.generationEvents.findOne({ conversationId })).toBeNull();
		expect(
			await collections.generationEvents.findOne({ conversationId: otherConversationId })
		).not.toBeNull();

		await collections.generationEvents.deleteMany({
			conversationId: { $in: [conversationId, otherConversationId] },
		});
	});

	it("nestedAgentCalls, mcpElicitations, abortedGenerations: same pattern", async () => {
		const conversationId = new ObjectId();
		await collections.nestedAgentCalls.insertOne({
			_id: new ObjectId(),
			conversationId,
			label: "sandbox",
			iteration: 1,
			toolName: "t",
			arguments: "{}",
			repeatCount: 1,
			status: "success",
			createdAt: new Date(),
		} as never);
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			elicitationId: "e1",
			conversationId,
			status: "pending",
			request: { elicitationId: "e1", server: "s", mode: "form", message: "m" },
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await collections.abortedGenerations.insertOne({ conversationId } as never);
		await collections.subAgentTranscripts.insertOne({ conversationId, uuid: "u" } as never);

		const ctx: EraseContext = { conversationIds: [conversationId] };
		for (const name of [
			"nestedAgentCalls",
			"mcpElicitations",
			"abortedGenerations",
			"subAgentTranscripts",
		]) {
			const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === name);
			if (!entry) throw new Error(`${name} must be registered`);
			expect(await entry.erase(new ObjectId(), ctx)).toBeGreaterThan(0);
		}

		expect(await collections.nestedAgentCalls.findOne({ conversationId })).toBeNull();
		expect(await collections.mcpElicitations.findOne({ conversationId })).toBeNull();
		expect(await collections.abortedGenerations.findOne({ conversationId })).toBeNull();
		expect(await collections.subAgentTranscripts.findOne({ conversationId })).toBeNull();
	});

	it("erases nothing when the erased person had no conversations", async () => {
		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "generationEvents");
		if (!entry) throw new Error("generationEvents must be registered");
		expect(await entry.erase(new ObjectId(), NO_CONVERSATIONS)).toBe(0);
	});
});

describe("turnStates and parkedCalls (reassign on merge, owner-or-conversation on erase)", () => {
	beforeAll(async () => {
		await ready;
	});

	it("turnStates: reassigns userId on merge, erases by owner or by conversation", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		const conversationId = new ObjectId();
		await collections.turnStates.insertOne({
			_id: new ObjectId(),
			conversationId,
			messageId: "m1",
			userId: stray,
			status: "done",
			producerId: "g1",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "turnStates");
		if (!entry) throw new Error("turnStates must be registered");
		expect(await entry.merge(stray, target)).toBe(1);
		expect((await collections.turnStates.findOne({ conversationId }))?.userId?.toString()).toBe(
			target.toString()
		);

		const erased = await entry.erase(target, { conversationIds: [] });
		expect(erased).toBe(1);
		expect(await collections.turnStates.findOne({ conversationId })).toBeNull();
	});

	it("turnStates: erase also reaches a row with no userId, by conversation id", async () => {
		const conversationId = new ObjectId();
		await collections.turnStates.insertOne({
			_id: new ObjectId(),
			conversationId,
			messageId: "m1",
			status: "done",
			producerId: "g1",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "turnStates");
		if (!entry) throw new Error("turnStates must be registered");
		const erased = await entry.erase(new ObjectId(), { conversationIds: [conversationId] });
		expect(erased).toBe(1);
		expect(await collections.turnStates.findOne({ conversationId })).toBeNull();
	});

	it("parkedCalls: reassigns userId on merge", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		const conversationId = new ObjectId();
		await collections.parkedCalls.insertOne({
			_id: new ObjectId(),
			parkedCallId: `p-${new ObjectId().toString()}`,
			conversationId,
			messageId: "m1",
			toolCallId: "t1",
			toolUuid: "u1",
			kind: "timer",
			status: "waiting",
			resumeAt: new Date(),
			reason: "r",
			userId: stray,
			attempts: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "parkedCalls");
		if (!entry) throw new Error("parkedCalls must be registered");
		expect(await entry.merge(stray, target)).toBe(1);
		expect((await collections.parkedCalls.findOne({ conversationId }))?.userId?.toString()).toBe(
			target.toString()
		);

		await collections.parkedCalls.deleteMany({ conversationId });
	});
});

describe("messageEvents and mcpOauthPending (delete-stray on merge, by-owner on erase)", () => {
	beforeAll(async () => {
		await ready;
	});

	it("messageEvents: deletes the stray's rows on merge, keeps the target's", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.messageEvents.insertMany([
			{
				userId: stray,
				expiresAt: new Date(Date.now() + 1000),
				type: "message",
				createdAt: new Date(),
			},
			{
				userId: target,
				expiresAt: new Date(Date.now() + 1000),
				type: "message",
				createdAt: new Date(),
			},
		] as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "messageEvents");
		if (!entry) throw new Error("messageEvents must be registered");
		expect(await entry.merge(stray, target)).toBe(1);
		expect(await collections.messageEvents.findOne({ userId: stray })).toBeNull();
		expect(await collections.messageEvents.findOne({ userId: target })).not.toBeNull();

		await collections.messageEvents.deleteMany({ userId: { $in: [stray, target] } });
	});

	it("mcpOauthPending: deletes the stray's rows on merge", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.mcpOauthPending.insertOne({
			_id: new ObjectId(),
			state: `s-${new ObjectId().toString()}`,
			connectorId: new ObjectId(),
			userId: stray,
			sessionId: "sess",
			verifier: "v",
			next: "/",
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 1000),
		} as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "mcpOauthPending");
		if (!entry) throw new Error("mcpOauthPending must be registered");
		expect(await entry.merge(stray, target)).toBe(1);
		expect(await collections.mcpOauthPending.findOne({ userId: stray })).toBeNull();
	});
});

describe("withheldDownloadTokens (delete-stray on merge, erased by string owner)", () => {
	beforeAll(async () => {
		await ready;
	});

	function row(owner: string) {
		return {
			_id: new ObjectId(),
			tokenHash: `h-${new ObjectId().toString()}`,
			owner,
			conversationId: new ObjectId(),
			sha256: "0".repeat(64),
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
		};
	}

	it("deletes the stray's links on merge, keeps the target's, and erases by owner", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.withheldDownloadTokens.insertMany([
			row(stray.toString()),
			row(target.toString()),
		] as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "withheldDownloadTokens");
		if (!entry) throw new Error("withheldDownloadTokens must be registered");
		expect(await entry.merge(stray, target)).toBe(1);
		expect(
			await collections.withheldDownloadTokens.findOne({ owner: stray.toString() })
		).toBeNull();
		expect(
			await collections.withheldDownloadTokens.findOne({ owner: target.toString() })
		).not.toBeNull();

		const ctx = { conversationIds: [] } as never;
		expect(await entry.count?.(target, ctx)).toBe(1);
		expect(await entry.erase(target, ctx)).toBe(1);
		expect(
			await collections.withheldDownloadTokens.findOne({ owner: target.toString() })
		).toBeNull();
	});
});

describe("generations (reassign on merge, by-owner on erase)", () => {
	beforeAll(async () => {
		await ready;
	});

	it("reassigns userId on merge and erases by owner", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.generations.insertOne({
			_id: new ObjectId(),
			generationId: "g1",
			conversationId: new ObjectId(),
			messageId: "m1",
			userId: stray,
			status: "running",
			seq: 0,
			lastHeartbeatAt: new Date(),
			startedAt: new Date(),
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "generations");
		if (!entry) throw new Error("generations must be registered");
		expect(await entry.merge(stray, target)).toBe(1);
		expect(
			await collections.generations.findOne({ generationId: "g1", userId: target })
		).not.toBeNull();

		expect(await entry.erase(target, NO_CONVERSATIONS)).toBe(1);
		expect(await collections.generations.findOne({ generationId: "g1" })).toBeNull();
	});
});

describe("the conversationFiles bucket entry", () => {
	beforeAll(async () => {
		await ready;
	});

	// Each upload's "finish" listener is attached BEFORE its end(): the second
	// upload used to get its listener only after the first had been awaited,
	// so when it finished in the meantime the event was already gone and the
	// test hung until its timeout (CI's check job, 2026-10-10, twice).
	it("erases a conversation's attachments and a legacy shared copy's, by owner", async () => {
		const userId = new ObjectId();
		const conversationId = new ObjectId();
		await collections.conversations.insertOne({
			_id: conversationId,
			userId,
			title: "t",
			messages: [],
			model: "m",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const sharedId = `shared-${new ObjectId().toString().slice(0, 8)}`;
		const shares = (await Database.getInstance()).rawCollection("sharedConversations");
		await shares.insertOne({
			_id: sharedId as never,
			userId,
			hash: sharedId,
			title: "t",
			messages: [],
			model: "m",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		const upload = (name: string, conversation: string) => putBlob(name, { conversation }, "hello");
		await Promise.all([
			upload(`${conversationId}-file`, conversationId.toString()),
			upload(`${sharedId}-file`, sharedId),
		]);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "bucket:conversationFiles");
		if (!entry) throw new Error("bucket:conversationFiles must be registered");
		const erased = await entry.erase(userId, { conversationIds: [conversationId] });
		expect(erased).toBe(2);

		const remaining = await findBlobs({
			"metadata.conversation": { $in: [conversationId.toString(), sharedId] },
		});
		expect(remaining).toHaveLength(0);

		await collections.conversations.deleteOne({ _id: conversationId });
		await shares.deleteOne({ _id: sharedId as never });
	});
});

describe("previewErasureCounts (the erasure preview's dry run)", () => {
	beforeAll(async () => {
		await ready;
	});

	it("counts what erase would remove, without removing it", async () => {
		const userId = new ObjectId();
		const conversationId = new ObjectId();
		await collections.conversations.insertOne({
			_id: conversationId,
			userId,
			title: "t",
			messages: [],
			model: "m",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await collections.memories.insertOne({
			_id: new ObjectId(),
			userId,
			content: "remember this",
			createdAt: new Date(),
		} as never);
		await collections.generationEvents.insertOne({
			_id: new ObjectId(),
			generationId: "g1",
			conversationId,
			messageId: "m1",
			seq: 1,
			event: { type: "stream", token: "hi" } as never,
			createdAt: new Date(),
		} as never);

		const ctx: EraseContext = { conversationIds: [conversationId] };
		const counts = await previewErasureCounts(userId, ctx);
		expect(counts.conversations).toBe(1);
		expect(counts.memories).toBe(1);
		expect(counts.generationEvents).toBe(1);

		// Nothing was actually deleted.
		expect(await collections.conversations.findOne({ _id: conversationId })).not.toBeNull();
		expect(await collections.memories.findOne({ userId })).not.toBeNull();
		expect(await collections.generationEvents.findOne({ conversationId })).not.toBeNull();

		// And a real erase afterwards removes exactly what was previewed.
		const conversationsEntry = USER_KEYED_COLLECTIONS.find((e) => e.name === "conversations");
		const memoriesEntry = USER_KEYED_COLLECTIONS.find((e) => e.name === "memories");
		const generationEventsEntry = USER_KEYED_COLLECTIONS.find((e) => e.name === "generationEvents");
		if (!conversationsEntry || !memoriesEntry || !generationEventsEntry) {
			throw new Error("expected entries missing from the registry");
		}
		expect(await conversationsEntry.erase(userId, ctx)).toBe(counts.conversations);
		expect(await memoriesEntry.erase(userId, ctx)).toBe(counts.memories);
		expect(await generationEventsEntry.erase(userId, ctx)).toBe(counts.generationEvents);
	});

	it("has an entry for every registered collection", async () => {
		const counts = await previewErasureCounts(new ObjectId(), { conversationIds: [] });
		expect(Object.keys(counts).sort()).toEqual(USER_KEYED_COLLECTIONS.map((e) => e.name).sort());
	});
});

describe("projectMemories erasure (notes follow the project, not the author)", () => {
	beforeAll(async () => {
		await ready;
	});

	it("deletes notes in projects the person owns, keeps the ones they wrote in other people's, and is previewed accurately", async () => {
		const erased = new ObjectId();
		const other = new ObjectId();
		const mine = new ObjectId();
		const theirs = new ObjectId();
		await collections.projects.deleteMany({ _id: { $in: [mine, theirs] } });
		await collections.projectMemories.deleteMany({ projectId: { $in: [mine, theirs] } });
		const now = new Date();
		await collections.projects.insertMany([
			{ _id: mine, userId: erased, name: "Mine", shares: [], createdAt: now, updatedAt: now },
			{ _id: theirs, userId: other, name: "Theirs", shares: [], createdAt: now, updatedAt: now },
		] as never);
		const row = (projectId: ObjectId, authorUserId: ObjectId, text: string) => ({
			_id: new ObjectId(),
			projectId,
			text,
			source: "user" as const,
			authorUserId,
			createdAt: now,
			updatedAt: now,
		});
		await collections.projectMemories.insertMany([
			row(mine, erased, "Mine, by me."),
			row(mine, other, "Mine, by a colleague."),
			row(theirs, erased, "Theirs, by me."),
			row(theirs, other, "Theirs, by them."),
		]);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "projectMemories");
		if (!entry) throw new Error("projectMemories is not registered");
		expect(entry.eraseRule).toBe("custom");
		const counts = await previewErasureCounts(erased, NO_CONVERSATIONS);
		expect(counts.projectMemories).toBe(2);

		expect(await entry.erase(erased, NO_CONVERSATIONS)).toBe(2);
		const left = await collections.projectMemories
			.find({ projectId: { $in: [mine, theirs] } })
			.toArray();
		expect(left.map((r) => r.text).sort()).toEqual(["Theirs, by me.", "Theirs, by them."]);

		// It must run before `projects` removes the rows it reads to find what the person owns.
		const names = USER_KEYED_COLLECTIONS.map((e) => e.name);
		expect(names.indexOf("projectMemories")).toBeLessThan(names.indexOf("projects"));

		// A merge moves authorship onto the target.
		const target = new ObjectId();
		expect(await entry.merge(erased, target)).toBe(1);
		expect(
			await collections.projectMemories.countDocuments({ projectId: theirs, authorUserId: target })
		).toBe(1);
	});
});

describe("projectDocuments erasure (documents follow the project, not the uploader)", () => {
	beforeAll(async () => {
		await ready;
	});

	it("deletes rows and stored files in projects the person owns, keeps what they added elsewhere, and previews it", async () => {
		const erased = new ObjectId();
		const other = new ObjectId();
		const mine = new ObjectId();
		const theirs = new ObjectId();
		const now = new Date();
		await collections.projects.deleteMany({ _id: { $in: [mine, theirs] } });
		await collections.projectDocuments.deleteMany({ projectId: { $in: [mine, theirs] } });
		await collections.projects.insertMany([
			{ _id: mine, userId: erased, name: "Mine", shares: [], createdAt: now, updatedAt: now },
			{ _id: theirs, userId: other, name: "Theirs", shares: [], createdAt: now, updatedAt: now },
		] as never);
		const docs = [
			{ projectId: mine, by: erased },
			{ projectId: mine, by: other },
			{ projectId: theirs, by: erased },
			{ projectId: theirs, by: other },
		].map(({ projectId, by }, i) => ({
			_id: new ObjectId(),
			projectId,
			name: `d${i}`,
			mime: "text/plain",
			bytes: 1,
			sha: `sha${i}`,
			chars: 1,
			status: "ready" as const,
			addedByUserId: by,
			createdAt: now,
			updatedAt: now,
		}));
		await collections.projectDocuments.insertMany(docs);
		for (const projectId of [mine, theirs]) {
			await putBlob(
				`project:${projectId}-x`,
				{ conversation: `project:${projectId}`, messageId: "m" },
				"b"
			);
		}

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "projectDocuments");
		if (!entry) throw new Error("projectDocuments is not registered");
		expect(entry.eraseRule).toBe("custom");
		expect((await previewErasureCounts(erased, NO_CONVERSATIONS)).projectDocuments).toBe(2);

		expect(await entry.erase(erased, NO_CONVERSATIONS)).toBe(2);
		const left = await collections.projectDocuments
			.find({ projectId: { $in: [mine, theirs] } })
			.toArray();
		expect(left.map((r) => r.name).sort()).toEqual(["d2", "d3"]);
		expect(
			await collections.blobStore.count("files", { "metadata.conversation": `project:${mine}` })
		).toBe(0);
		expect(
			await collections.blobStore.count("files", { "metadata.conversation": `project:${theirs}` })
		).toBe(1);

		const names = USER_KEYED_COLLECTIONS.map((e) => e.name);
		expect(names.indexOf("projectDocuments")).toBeLessThan(names.indexOf("projects"));

		const target = new ObjectId();
		expect(await entry.merge(erased, target)).toBe(1);
		await removeBlobs({ "metadata.conversation": `project:${theirs}` });
	});
});

describe("pushSubscriptions: a person's devices go with them", () => {
	beforeAll(async () => {
		await ready;
	});

	const device = (userId: ObjectId) => ({
		_id: new ObjectId(),
		userId,
		endpoint: `https://push.example.net/${new ObjectId().toString()}`,
		p256dh: "k",
		auth: "a",
		label: "Chrome on Linux",
		createdAt: new Date(),
		lastSeenAt: new Date(),
	});

	it("erases only the erased person's devices", async () => {
		const gone = new ObjectId();
		const kept = new ObjectId();
		await collections.pushSubscriptions.insertMany([device(gone), device(gone), device(kept)]);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "pushSubscriptions");
		if (!entry) throw new Error("pushSubscriptions must be registered");
		expect(await entry.erase(gone, NO_CONVERSATIONS)).toBe(2);

		expect(await collections.pushSubscriptions.countDocuments({ userId: gone })).toBe(0);
		expect(await collections.pushSubscriptions.countDocuments({ userId: kept })).toBe(1);
		await collections.pushSubscriptions.deleteMany({ userId: kept });
	});

	it("moves a stray's devices onto the target on a merge", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		await collections.pushSubscriptions.insertMany([device(stray), device(target)]);

		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "pushSubscriptions");
		if (!entry) throw new Error("pushSubscriptions must be registered");
		expect(await entry.merge(stray, target)).toBe(1);

		expect(await collections.pushSubscriptions.countDocuments({ userId: target })).toBe(2);
		expect(await collections.pushSubscriptions.countDocuments({ userId: stray })).toBe(0);
		await collections.pushSubscriptions.deleteMany({ userId: target });
	});
});

describe("agentReviewLog: the reviewer's decisions go with their person", () => {
	const row = (userId: ObjectId) => ({
		time: new Date(),
		userId,
		deviceId: "d",
		machine: "m",
		sessionId: "s",
		class: "command" as const,
		summary: "npm test",
		probability: 0.95,
		outcome: "allowed" as const,
		reason: "routine",
		applied: true,
		modelId: "judge",
	});

	it("is registered, owner-keyed", () => {
		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "agentReviewLog");
		expect(entry?.ownerField).toBe("userId");
	});

	it("erases only the erased person's rows, and moves a stray's onto the target on a merge", async () => {
		const [gone, kept, stray, target] = [
			new ObjectId(),
			new ObjectId(),
			new ObjectId(),
			new ObjectId(),
		];
		await collections.agentReviewLog.insertMany([row(gone), row(kept), row(stray)]);
		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "agentReviewLog");
		if (!entry) throw new Error("must be registered");
		expect(await entry.erase(gone, NO_CONVERSATIONS)).toBe(1);
		expect(await collections.agentReviewLog.countDocuments({ userId: kept })).toBe(1);
		await entry.merge(stray, target);
		expect(await collections.agentReviewLog.countDocuments({ userId: target })).toBe(1);
		expect(await collections.agentReviewLog.countDocuments({ userId: stray })).toBe(0);
		await collections.agentReviewLog.deleteMany({ userId: { $in: [kept, target] } });
	});
});

describe("agentReviewUserSettings: a user's reviewer settings go with their person (ADR 0109)", () => {
	const doc = (userId: ObjectId, decisionModelId: string) => ({
		userId,
		enabled: true,
		decisionModelId,
		threshold: 0.85,
		instructions: "",
		perClass: {},
		maxPerHourPerMachine: 300,
	});
	const entry = () => {
		const found = USER_KEYED_COLLECTIONS.find((e) => e.name === "agentReviewUserSettings");
		if (!found) throw new Error("must be registered");
		return found;
	};

	it("is registered, owner-keyed, one per account", () => {
		expect(entry()).toMatchObject({ ownerField: "userId", mergeRule: "keep-target-delete-stray" });
	});

	it("erases only the erased person's document", async () => {
		const [gone, kept] = [new ObjectId(), new ObjectId()];
		await collections.agentReviewUserSettings.insertMany([doc(gone, "a"), doc(kept, "b")] as never);
		expect(await entry().erase(gone, NO_CONVERSATIONS)).toBe(1);
		expect(await collections.agentReviewUserSettings.countDocuments({ userId: kept })).toBe(1);
		await collections.agentReviewUserSettings.deleteMany({ userId: kept });
	});

	it("a merge keeps the target's own document, or moves the stray's when the target has none", async () => {
		const [stray, target, bare] = [new ObjectId(), new ObjectId(), new ObjectId()];
		await collections.agentReviewUserSettings.insertMany([
			doc(stray, "stray-model"),
			doc(target, "target-model"),
		] as never);
		await entry().merge(stray, target);
		expect(await collections.agentReviewUserSettings.countDocuments({ userId: stray })).toBe(0);
		expect(
			(await collections.agentReviewUserSettings.findOne({ userId: target }))?.decisionModelId
		).toBe("target-model");
		await collections.agentReviewUserSettings.insertOne(doc(stray, "moves") as never);
		await entry().merge(stray, bare);
		expect(
			(await collections.agentReviewUserSettings.findOne({ userId: bare }))?.decisionModelId
		).toBe("moves");
		await collections.agentReviewUserSettings.deleteMany({ userId: { $in: [target, bare] } });
	});
});

describe("project files (ADR 0137): who added one follows a merge, and a project's space goes with its owner", () => {
	beforeAll(async () => {
		await ready;
	});

	it("moves `projectFile.addedByUserId` from the stray to the target, and leaves other documents alone", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		const storeId = new ObjectId();
		const now = new Date();
		const row = (over: Record<string, unknown>) => ({
			_id: new ObjectId(),
			storeId,
			title: "t",
			chars: 0,
			chunkCount: 0,
			status: "ready",
			error: "",
			embeddingModel: null,
			indexedAt: null,
			createdAt: now,
			updatedAt: now,
			...over,
		});
		await collections.knowledgeDocuments.insertMany([
			row({ projectFile: { addedByUserId: stray, origin: "upload", pinned: false, bytes: 1 } }),
			row({
				projectFile: { addedByUserId: new ObjectId(), origin: "upload", pinned: true, bytes: 1 },
			}),
			row({ sourceRef: "chat:conversation:abc" }),
		] as never);
		try {
			const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "knowledgeDocuments");
			if (!entry) throw new Error("knowledgeDocuments is not registered");
			expect(entry.mergeRule).toBe("reassign");
			expect(await entry.merge(stray, target)).toBe(1);
			const moved = await collections.knowledgeDocuments
				.find({ storeId, "projectFile.addedByUserId": target })
				.toArray();
			expect(moved).toHaveLength(1);
			expect(await collections.knowledgeDocuments.countDocuments({ storeId })).toBe(3);
		} finally {
			await collections.knowledgeDocuments.deleteMany({ storeId });
		}
	});
});
