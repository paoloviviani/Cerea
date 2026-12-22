/**
 * With the re-key on, and in the `done` state, no planned collection receives an `ObjectId` owner for
 * a user who has a gateway id, through the write paths driven here. The check is on the driver
 * (`ownerWriteGuard.testHelpers.ts`), so it does not depend on what a path's types say. It covers
 * only the paths listed; `seen` pins which collections that is.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));
vi.mock("#lib/server/schedules/limits.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/limits.ts")>()),
	schedulesEnabled: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const { installOwnerWriteGuard } = await import("./ownerWriteGuard.testHelpers.ts");
const { PERSON_KEY_PLAN } = await import("./personKeyPlan.ts");
await import("#lib/server/schedules/chatScheduleExecutor.ts");
const schedules = await import("#lib/server/schedules/store.ts");
const grants = await import("#lib/server/schedules/grants.ts");
const runTokens = await import("#lib/server/runTools/runToken.ts");
const audit = await import("#lib/server/code/audit.ts");
const relay = await import("#lib/server/code/relay/limits.ts");
const relayTickets = await import("#lib/server/code/relay/tickets.ts");
const tasks = await import("#lib/server/backgroundTasks/store.ts");
const skills = await import("#lib/server/skills/service.ts");
const settings = await import("#lib/server/settingsStore.ts");
const review = await import("#lib/server/agentReview.ts");
const marks = await import("#lib/server/code/reviewMarks.ts");
const pairing = await import("#lib/server/code/appPairing.ts");
const origins = await import("#lib/server/code/messageOrigins.ts");
const chatWake = await import("#lib/server/code/chatWake.ts");
const files = await import("#lib/server/transfer/fileRegistry.ts");
const toolRuns = await import("#lib/server/tools/runs.ts");
const userKeys = await import("#lib/server/mcp/userKeys.ts");
const switches = await import("#lib/server/mcp/deploymentModes.ts");
const memories = await import("#lib/server/memory/service.ts");
const push = await import("#lib/server/push/store.ts");
const download = await import("#lib/server/files/withheldDownloadToken.ts");
const tickets = await import("#lib/server/transfer/tickets.ts");
const webFetch = await import("#lib/server/webFetchCache.ts");
const turns = await import("#lib/server/generation/turnState.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;
let guard: ReturnType<typeof installOwnerWriteGuard>;

beforeAll(async () => {
	await dbm.ready;
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	await h.enableRekey();
	await h.finishRekey();
	guard = installOwnerWriteGuard();
});
afterEach(async () => {
	guard.restore();
	await h.disableRekey();
});
afterAll(() => vi.restoreAllMocks());

/** Every write path driven, each with the account id the signed-in request would hold. */
async function drive(userId: ObjectId) {
	const conversationId = new ObjectId();
	await dbm.collections.conversations.insertOne({
		_id: conversationId,
		userId: a.gatewayUserId,
		title: "t",
		model: "m",
		messages: [],
	} as never);
	const deviceId = new ObjectId().toString();
	const sessionId = "ses_1";
	await grants.saveGrant(userId, { access_token: "a", refresh_token: "r" } as never);
	await schedules.createSchedule(userId, {
		name: "s",
		kind: "chat",
		prompt: "p",
		recurrence: { type: "weekly", day: 1, at: "08:00" },
		timezone: "UTC",
		target: { mode: "continue", conversationId: conversationId.toString() },
	});
	await runTokens.mintRunToken({ userId, deviceId, sessionId, rootSessionId: sessionId });
	await audit.recordCodeAuditRow(userId, { action: "code.command" } as never);
	await relay.noteAsk(userId, deviceId);
	await relay.takeList(userId, deviceId);
	await relay.writeLedger(userId, deviceId, sessionId, 1, 0);
	await relayTickets.recordTicket({
		userId,
		deviceId,
		requestId: "r1",
		callerSessionId: sessionId,
		hash: "h",
		facts: {} as never,
	});
	await tasks.createTask({
		userId,
		conversationId,
		title: "t",
		task: "t",
		tools: [],
		budgets: {} as never,
	});
	await skills.createSkill(userId, "---\nname: guard\ndescription: d\n---\nbody");
	await settings.updateSettings({ userId }, { $set: { updatedAt: new Date() } }, { upsert: true });
	await review.saveUserReviewSettings(userId, {});
	await marks.saveReviewMark(userId, deviceId, sessionId, {
		turn: 1,
		path: "a.ts",
		marks: [],
	} as never);
	await pairing.mintAppPairing(userId, "machine-0001");
	await origins.recordPromptOrigin({ userId, deviceId, sessionId }, "m1", { origin: "typed" });
	await chatWake.rememberChat(userId, {
		deviceId,
		sessionId,
		conversationId,
		workspaceId: "w",
		title: "t",
		machine: "m",
		workspace: "w",
	});
	await files.registerVersion({
		userId,
		scope: { kind: "agentSession", deviceId, sessionId },
		path: "a.txt",
		provenance: "agent" as never,
		version: { sha256: "0".repeat(64), size: 1, mime: "text/plain", at: new Date() } as never,
	});
	await toolRuns.createToolRun({
		userId,
		tool: "ocr" as never,
		name: "a.txt",
		mime: "text/plain",
		bytes: new Uint8Array([1]),
		options: {},
		payload: { text: "x" },
	});
	await userKeys.storeUserKey({ _id: new ObjectId() } as never, userId, "key");
	await switches.setSwitch(userId, "connector:x", false);
	await memories.rememberFact({ userId, text: "a fact", source: "user" as never });
	await push.saveSubscription(userId, {
		endpoint: "https://push.example.com/e",
		p256dh: Buffer.alloc(65, 4).toString("base64url"),
		auth: Buffer.alloc(16, 1).toString("base64url"),
	});
	await download.mintWithheldDownloadToken({
		owner: userId.toString(),
		conversationId,
		sha256: "0".repeat(64),
	});
	await tickets.mintUploadTicket({ userId, maxSize: 10 });
	const scope = { kind: "agentSession", deviceId, sessionId } as const;
	await files.reserveScopeUsage(userId, scope, { copies: 1, bytes: 1 }, { copies: 10, bytes: 10 });
	await files.markScopeMissing(userId, scope);
	await webFetch.putCachedFetch({ conversationId, userId }, "https://example.com/", {
		text: "t",
	} as never);
	await turns.turnRunning({ conversationId, messageId: "m1", producerId: "p", userId });
	await review.appendReviewLog({ userId, summary: "s", reason: "r" } as never);
}

describe("with the re-key on", () => {
	it("no write path stores an account id as an owner", async () => {
		await drive(a._id);
		expect([...guard.violations]).toEqual([]);
		const planned = new Set(
			Object.values(PERSON_KEY_PLAN).flatMap((e) =>
				Array.isArray(e) ? e.map((t) => `${t.collection}.${t.field}`) : []
			)
		);
		expect([...guard.seen].filter((s) => planned.has(s)).sort()).toEqual([
			"agentReviewLog.userId",
			"agentReviewUserSettings.userId",
			"agentScopeMissing.userId",
			"agentSessionChats.userId",
			"backgroundTasks.userId",
			"codeAppPairings.userId",
			"codeAudit.userId",
			"codeMessageOrigins.userId",
			"codeRelayEvents.userId",
			"codeRelayLedger.userId",
			"codeRelayTickets.userId",
			"codeReviewMarks.userId",
			"codeRunTokens.userId",
			"connectorSwitches.userId",
			"conversations.userId",
			"fileRegistry.userId",
			"fileScopeUsage.userId",
			"mcpTokens.userId",
			"memories.userId",
			"pushSubscriptions.userId",
			"scheduleCounts._id",
			"scheduleGrants.userId",
			"schedules.userId",
			"settings.userId",
			"skills.userId",
			"toolRuns.userId",
			"transferTickets.userId",
			"turnStates.userId",
			"webFetchCache.userId",
			"withheldDownloadTokens.owner",
		]);
	});

	// The calls are made from this file, which the guard takes for application code.
	const forms: [string, (id: ObjectId) => Promise<unknown>][] = [
		[
			"an upsert by $eq",
			(id) =>
				dbm.collections.memories.updateOne(
					{ userId: { $eq: id } },
					{ $set: { updatedAt: new Date() } },
					{ upsert: true }
				),
		],
		[
			"an upsert by a one-element $in",
			(id) =>
				dbm.collections.memories.updateOne(
					{ userId: { $in: [id] } },
					{ $set: { updatedAt: new Date() } },
					{ upsert: true }
				),
		],
		[
			"an upsert by $and",
			(id) =>
				dbm.collections.memories.findOneAndUpdate(
					{ $and: [{ content: "none" }, { userId: id }] },
					{ $set: { updatedAt: new Date() } },
					{ upsert: true }
				),
		],
		[
			"a pipeline $replaceWith",
			(id) =>
				dbm.collections.memories.updateOne(
					{ content: "none" },
					[{ $replaceWith: { $mergeObjects: ["$$ROOT", { userId: id }] } }],
					{ upsert: true }
				),
		],
		[
			"an ordered bulk insert",
			(id) => {
				const bulk = dbm.collections.memories.initializeOrderedBulkOp();
				bulk.insert({ _id: new ObjectId(), userId: id } as never);
				return bulk.execute();
			},
		],
		[
			"an unordered bulk upsert",
			(id) => {
				const bulk = dbm.collections.memories.initializeUnorderedBulkOp();
				bulk
					.find({ userId: id })
					.upsert()
					.updateOne({ $set: { updatedAt: new Date() } });
				return bulk.execute();
			},
		],
		[
			"a replaceOne upsert keyed by _id",
			(id) =>
				dbm.collections.scheduleCounts.replaceOne({ _id: id }, { count: 0 } as never, {
					upsert: true,
				}),
		],
		[
			"a bulkWrite replaceOne upsert keyed by _id",
			(id) =>
				dbm.collections.scheduleCounts.bulkWrite([
					{ replaceOne: { filter: { _id: id }, replacement: { count: 0 } as never, upsert: true } },
				]),
		],
	];

	it.each(forms)("sees an account id written by %s", async (_name, write) => {
		await write(a._id);
		expect([...guard.violations]).toHaveLength(1);
		await dbm.collections.memories.deleteMany({});
		await dbm.collections.scheduleCounts.deleteMany({});
	});

	it("does not report an upsert whose filter names several owners", async () => {
		await dbm.collections.memories.updateOne(
			{ userId: { $in: [a._id, a.gatewayUserId] } },
			{ $set: { updatedAt: new Date() } },
			{ upsert: true }
		);
		expect([...guard.violations]).toEqual([]);
		await dbm.collections.memories.deleteMany({});
	});

	it("catches an application write that stores one", async () => {
		// `writeOwnerKey` as the identity function stands for a path that forgets it.
		const personKey = await import("./personKey.ts");
		vi.spyOn(personKey, "writeOwnerKey").mockImplementationOnce(async (owner) => owner);
		await relay.noteAsk(a._id, "d");
		expect([...guard.violations]).toEqual([
			expect.stringContaining(
				"codeRelayEvents.userId written by src/lib/server/code/relay/limits.ts"
			),
		]);
	});
});
