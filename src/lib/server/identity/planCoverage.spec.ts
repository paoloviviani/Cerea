/**
 * For every target of `PERSON_KEY_PLAN` that a merge acts on: rows of the stray are stored under
 * each of its keys (and one row of the target under its own), the registry's merge runs, and no row
 * is left under the stray's keys, while the target holds what the entry's rule says (all three for
 * a moving rule, only its own for a deleting one). It proves that much only: not the rules on a
 * unique-key collision, and nothing about reads, writes or erasure. The targets it does not walk are
 * named in `NOT_WALKED`, and the list is checked, so a target cannot drop out unnoticed.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId, type Collection, type Document } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const { PERSON_KEY_PLAN } = await import("./personKeyPlan.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;
let b: Person;

/** Every plan target this spec does not walk, and why. Adding one needs a reason as good. */
const NOT_WALKED: Record<string, string> = {
	// The blob store: not documents with an owner field. Covered by `contentPersonKey.spec.ts`.
	"bucket:knowledgeBlobs:metadata/owner": "blob",
	"bucket:contentBlobs": "blob",
	// The counter is rebuilt from the schedules, so the merge leaves it alone.
	"scheduleCounts:_id": "no-op",
	// Conversation-keyed entries move nothing on a merge. The user named in these rows stays the
	// stray's until the re-key or the alias work moves it.
	"liveDocuments:userId": "follows-conversation",
	"mcpElicitations:userId": "follows-conversation",
	"subAgentRuns:userId": "follows-conversation",
	// `mergeFileRegistry` takes the stray's key as given: its own specs.
	"fileRegistry:userId": "alias work",
	// Who did it, on a row whose owner is another field.
	"codeRelayTickets:approvedBy": "attribution",
	"knowledgeDocuments:assistantAdded/userId": "attribution",
};

const planned = Object.entries(PERSON_KEY_PLAN).flatMap(([name, targets]) =>
	Array.isArray(targets) ? targets.map((target) => ({ name, target })) : []
);

/** Unique on the owner alone: the stray's rows collide with the target's, which stays. */
const ONE_PER_USER = new Set(["connectorSwitches"]);

const walked = planned
	.filter(({ target }) => !NOT_WALKED[target.id])
	.map(({ name, target }) => ({
		name,
		collection: target.collection,
		field: target.field,
		rule: h.entryFor(name).mergeRule,
	}));

/** Rows of the target's after a merge: its own, plus the stray's two where the rule moves them. */
const TARGET_AFTER: Partial<Record<string, number>> = {
	reassign: 3,
	"reassign-unique-keep-target": 3,
	"reassign-unique-rename": 3,
	"keep-target-delete-stray": 1,
	"delete-stray": 1,
};

const UNIQUE_FIELDS = [
	"connectorId",
	"deviceId",
	"elicitationId",
	"endpoint",
	"generationId",
	"machineId",
	"name",
	"nameKey",
	"parkedCallId",
	"path",
	"runId",
	"scopeKey",
	"sessionId",
	"slot",
	"start",
	"state",
	"tokenHash",
	"uploadId",
];

const nested = (field: string, value: unknown): Document =>
	field
		.split(".")
		.reverse()
		.reduce<unknown>((inner, key) => ({ [key]: inner }), value) as Document;

const rows = async (name: string): Promise<Collection<Document>> =>
	(await dbm.Database.getInstance()).rawCollection(name);

beforeAll(async () => {
	await dbm.ready;
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
	await h.enableRekey();
});
afterEach(async () => {
	await h.disableRekey();
	for (const { collection } of walked) await (await rows(collection)).deleteMany({});
});

describe("every collection of the re-key plan", () => {
	it("is walked, or named with the reason it is not", () => {
		const skipped = planned.filter(({ target }) => NOT_WALKED[target.id]);
		expect(skipped.map(({ target }) => target.id).sort()).toEqual(Object.keys(NOT_WALKED).sort());
		for (const { name, target } of planned) {
			const rule = h.entryFor(name).mergeRule;
			if (rule !== "follows-conversation" && rule !== "no-op") continue;
			expect(NOT_WALKED[target.id], `${target.id} (${rule}) must be named`).toBeTruthy();
		}
	});

	it.each(walked)("$name merges $field under both of a user's keys ($rule)", async (target) => {
		const collection = await rows(target.collection);
		for (const owner of [a._id, a.gatewayUserId, b.gatewayUserId]) {
			const key = target.name === "withheldDownloadTokens" ? owner.toString() : owner;
			const unique = new ObjectId().toString();
			await collection.insertOne({
				// Fields some unique index names; distinct so that only the owner is under test.
				...Object.fromEntries(UNIQUE_FIELDS.map((field) => [field, unique])),
				conversationId: new ObjectId(),
				...nested(target.field, key),
			});
		}
		const under = (user: Person) => ({
			[target.field]: { $in: [user._id, user._id.toString(), user.gatewayUserId] },
		});
		expect(await collection.countDocuments(under(a))).toBe(2);
		await h.entryFor(target.name).merge(a._id, b._id);
		expect(await collection.countDocuments(under(a))).toBe(0);
		expect(await collection.countDocuments(under(b))).toBe(
			ONE_PER_USER.has(target.name) ? 1 : TARGET_AFTER[target.rule]
		);
	});
});
