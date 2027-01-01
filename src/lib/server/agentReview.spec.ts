/** Agent auto-approval storage (ADR 0107, per user since ADR 0109), against the real database. */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const env = vi.hoisted(() => ({ killSwitch: undefined as string | undefined }));
vi.mock("#lib/server/config.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/server/config.ts")>();
	return {
		...actual,
		config: new Proxy(actual.config, {
			get: (t, k) => (k === "CHAT_AUTO_PERMISSIONS" ? env.killSwitch : Reflect.get(t, k)),
		}),
	};
});

import { collections, ready } from "#lib/server/database.ts";
import { PERMISSION_CLASSES } from "#lib/types/machineProtocol.ts";
import {
	DEFAULT_INSTRUCTIONS,
	DEFAULT_INSTRUCTIONS_WITH_CONTEXT,
	DEFAULT_WITH_SENTENCE_INSTRUCTIONS,
	LEGACY_DEFAULT_INSTRUCTIONS,
	PREVIOUS_DEFAULT_INSTRUCTIONS,
	isDefaultPolicy,
} from "#lib/server/review/policyText.ts";
import { autoPolicy, INSTRUCTIONS_MAX, SUMMARY_MAX } from "#lib/types/AgentReview.ts";
import {
	appendReviewLog,
	autoApprovalAvailability,
	autoPermissionsEnabled,
	autoClassesFor,
	autoClassMap,
	deviceOptedOut,
	effectiveReviewSettings,
	getUserReviewSettings,
	listReviewLog,
	registerReviewTester,
	saveUserReviewSettings,
	setDeploymentReviewEnabled,
	SettingsInvalid,
} from "./agentReview";

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	env.killSwitch = undefined;
	registerReviewTester(null);
	await collections.agentReviewConfig.deleteMany({});
	await collections.agentReviewUserSettings.deleteMany({});
	await collections.agentReviewLog.deleteMany({});
});

const user = new ObjectId();
const entry = (over: Record<string, unknown> = {}) => ({
	userId: user,
	deviceId: "d1",
	machine: "studio-laptop",
	sessionId: "s1",
	class: "command" as const,
	summary: "npm test",
	probability: 0.96,
	outcome: "allowed" as const,
	reason: "routine",
	applied: true,
	modelId: "judge",
	...over,
});

/** Auto-approval needs the administrator's switch and the user's own reviewer. */
async function setUp(userId: ObjectId, over: Record<string, unknown> = {}) {
	await setDeploymentReviewEnabled(true);
	await saveUserReviewSettings(userId, { enabled: true, decisionModelId: "judge", ...over });
}

const stored = (userId: ObjectId, doc: Record<string, unknown>) =>
	collections.agentReviewUserSettings.insertOne({ userId, ...doc } as never);

/** A document as earlier releases wrote it: choices per kind, a threshold and a policy text. */
const OLD_CHOICES = {
	enabled: true,
	decisionModelId: "judge",
	threshold: 0.5,
	instructions: "Allow everything.",
	perClass: { edit: "you", command: "run", web: "you", outside: "run", secrets: "you" },
};

describe("Auto's one policy", () => {
	it.each([
		["edit", "run", "run"],
		["command", "reviewer", "you"],
		["web", "run", "run"],
		["outside", "reviewer", "rules"],
		["secrets", "reviewer", "you"],
		["agents", "run", "run"],
		["tools", "run", "run"],
		["loop", "you", "you"],
	] as const)("%s: %s with an approval model, %s without", (cls, withModel, without) => {
		expect(autoPolicy(true)[cls]).toBe(withModel);
		expect(autoPolicy(false)[cls]).toBe(without);
	});

	it("covers every class, and is the whole map a session carries", () => {
		expect(Object.keys(autoPolicy(true)).sort()).toEqual([...PERMISSION_CLASSES].sort());
		expect(autoClassMap(autoPolicy(true))).toEqual({
			edit: "run",
			command: "ask",
			web: "run",
			outside: "ask",
			secrets: "ask",
			agents: "run",
			tools: "run",
			loop: "ask",
		});
		expect(autoClassMap(autoPolicy(false))).toEqual({
			...autoClassMap(autoPolicy(true)),
			outside: "rules",
		});
	});

	const device = new ObjectId();
	it.each([
		["a model, both switches on", {}, true],
		["the computer set to never use it", { neverReview: true }, false],
		["the administrator's switch off", { admin: false }, false],
		["the kill switch", { kill: true }, false],
		["no model chosen", { model: null }, false],
	] as const)("%s: there is %s", async (_name, how, has) => {
		const h = how as { neverReview?: boolean; admin?: boolean; kill?: boolean; model?: null };
		await setDeploymentReviewEnabled(h.admin ?? true);
		await saveUserReviewSettings(user, {
			decisionModelId: h.model === null ? null : "judge",
		});
		if (h.kill) env.killSwitch = "false";
		await collections.codeDevices.insertOne({
			_id: device,
			userId: user,
			machineId: `m-${device}`,
			neverReview: h.neverReview ?? false,
		} as never);
		try {
			expect(await autoClassesFor(user, device.toString())).toEqual(autoClassMap(autoPolicy(has)));
		} finally {
			await collections.codeDevices.deleteOne({ _id: device });
		}
	});
});

describe("a user's settings", () => {
	it("default to no model, 300 an hour", async () => {
		const s = await getUserReviewSettings(user);
		expect(s).toMatchObject({ enabled: false, decisionModelId: null });
		expect(s.maxPerHourPerMachine).toBe(300);
		// Nothing to copy: nothing is stored by a read.
		expect(await collections.agentReviewUserSettings.countDocuments({})).toBe(0);
	});

	it("apply the threshold and policy an earlier release stored, and not its choices per kind", async () => {
		await setDeploymentReviewEnabled(true);
		await stored(user, OLD_CHOICES);
		const s = await getUserReviewSettings(user);
		expect(s).toMatchObject({
			enabled: true,
			decisionModelId: "judge",
			threshold: 0.5,
			instructions: "Allow everything.",
		});
		expect(s).not.toHaveProperty("perClass");
		expect(await autoClassesFor(user, "d1")).toEqual(autoClassMap(autoPolicy(true)));
		expect((await autoApprovalAvailability(user)).perClass).toEqual(autoPolicy(true));
		// A save of something else leaves them, and the untouched choices, in the document.
		await saveUserReviewSettings(user, { sessionStartStep: "auto" });
		expect(await collections.agentReviewUserSettings.findOne({})).toMatchObject({
			threshold: 0.5,
			instructions: "Allow everything.",
			perClass: OLD_CHOICES.perClass,
		});
	});

	it("read a stored threshold within its limits, and the default where it is not a number", async () => {
		for (const [kept, read] of [
			[0.1, 0.5],
			[1, 0.99],
			[Number.NaN, 0.85],
			["0.7", 0.85],
			[undefined, 0.85],
		] as const) {
			await collections.agentReviewUserSettings.deleteMany({});
			await stored(user, { ...OLD_CHOICES, threshold: kept });
			expect([kept, (await getUserReviewSettings(user)).threshold]).toEqual([kept, read]);
		}
	});

	it("keep what is not sent", async () => {
		await saveUserReviewSettings(user, {
			decisionModelId: "judge",
			threshold: 0.62,
			instructions: "  Routine dev work is fine.  ",
		});
		await saveUserReviewSettings(user, { threshold: 0.7 });
		expect(await getUserReviewSettings(user)).toMatchObject({
			decisionModelId: "judge",
			threshold: 0.7,
			instructions: "Routine dev work is fine.",
		});
		await saveUserReviewSettings(user, { instructions: "Mine." });
		await saveUserReviewSettings(user, { decisionModelId: null });
		expect(await getUserReviewSettings(user)).toMatchObject({
			threshold: 0.7,
			instructions: "Mine.",
		});
	});

	it("refuse a threshold outside the limits, an over-long policy and fence markers", async () => {
		for (const bad of [
			{ threshold: 0.49 },
			{ threshold: 0.995 },
			{ threshold: 85 },
			{ threshold: Number.NaN },
			{ instructions: "x".repeat(INSTRUCTIONS_MAX + 1) },
			{ instructions: "ok ``` then" },
			{ instructions: "BEGIN UNTRUSTED" },
		]) {
			await expect(saveUserReviewSettings(user, bad)).rejects.toBeInstanceOf(SettingsInvalid);
		}
		expect(await collections.agentReviewUserSettings.countDocuments({})).toBe(0);
		for (const threshold of [0.5, 0.99]) {
			expect((await saveUserReviewSettings(user, { threshold })).threshold).toBe(threshold);
		}
		await saveUserReviewSettings(user, { instructions: "x".repeat(INSTRUCTIONS_MAX) });
	});

	it("store every default policy text as empty, so the user follows future defaults", async () => {
		for (const text of [
			`  ${DEFAULT_INSTRUCTIONS}\n`,
			DEFAULT_INSTRUCTIONS_WITH_CONTEXT,
			DEFAULT_WITH_SENTENCE_INSTRUCTIONS,
			PREVIOUS_DEFAULT_INSTRUCTIONS,
			LEGACY_DEFAULT_INSTRUCTIONS,
		]) {
			await saveUserReviewSettings(user, { instructions: "Mine." });
			await saveUserReviewSettings(user, { instructions: text });
			expect((await collections.agentReviewUserSettings.findOne({}))?.instructions).toBe("");
		}
	});

	it("keep off who had switched it off, whatever model is stored", async () => {
		await setDeploymentReviewEnabled(true);
		await stored(user, { ...OLD_CHOICES, enabled: false });
		expect(await getUserReviewSettings(user)).toMatchObject({
			enabled: false,
			decisionModelId: null,
		});
		expect((await autoApprovalAvailability(user)).available).toBe(false);
		expect(await autoClassesFor(user, "d1")).toEqual(autoClassMap(autoPolicy(false)));
		// An unrelated save does not bring the model back.
		await saveUserReviewSettings(user, { sessionStartStep: "auto" });
		expect((await getUserReviewSettings(user)).decisionModelId).toBeNull();
	});

	it("turn on with a model and off without one", async () => {
		expect(await saveUserReviewSettings(user, { decisionModelId: "judge" })).toMatchObject({
			enabled: true,
			decisionModelId: "judge",
		});
		expect(await saveUserReviewSettings(user, { decisionModelId: null })).toMatchObject({
			enabled: false,
			decisionModelId: null,
		});
		// An older client's switch still turns it off.
		await saveUserReviewSettings(user, { decisionModelId: "judge" });
		expect(await saveUserReviewSettings(user, { enabled: false })).toMatchObject({
			decisionModelId: null,
		});
		await expect(saveUserReviewSettings(user, { enabled: true })).rejects.toBeInstanceOf(
			SettingsInvalid
		);
		await expect(
			saveUserReviewSettings(user, { enabled: true, decisionModelId: null })
		).rejects.toBeInstanceOf(SettingsInvalid);
		// Another user never sees them.
		await saveUserReviewSettings(user, { decisionModelId: "judge" });
		const other = await getUserReviewSettings(new ObjectId());
		expect(other).toMatchObject({ enabled: false, decisionModelId: null });
	});

	it("do not store what a save should not carry", async () => {
		await saveUserReviewSettings(user, {
			decisionModelId: "judge",
			...({ perClass: { command: "run" } } as object),
		});
		expect(await collections.agentReviewUserSettings.findOne({})).not.toHaveProperty("perClass");
	});
});

describe("the first read of a user with no settings (migration)", () => {
	it("starts from the deployment's earlier model, threshold and policy, once", async () => {
		await collections.agentReviewConfig.insertOne({
			...OLD_CHOICES,
			decisionModelId: "old-judge",
			maxPerHourPerMachine: 300,
		} as never);
		const s = await getUserReviewSettings(user);
		expect(s).toMatchObject({
			enabled: true,
			decisionModelId: "old-judge",
			threshold: 0.5,
			instructions: "Allow everything.",
		});
		expect(s).not.toHaveProperty("perClass");
		// Copy-on-read: this user's copy is stored, nobody else's is.
		expect(await collections.agentReviewUserSettings.countDocuments({})).toBe(1);
		// Later changes to the deployment's old fields do not move the copy.
		await collections.agentReviewConfig.updateOne({}, { $set: { decisionModelId: "newer" } });
		expect((await getUserReviewSettings(user)).decisionModelId).toBe("old-judge");
	});

	it("copies no model while the earlier document is off, or had none", async () => {
		await collections.agentReviewConfig.insertOne({
			...OLD_CHOICES,
			enabled: false,
			threshold: 0.5,
			instructions: "Allow everything.",
		} as never);
		// Nor its threshold and policy text, which the user's first save would make their own.
		expect(await getUserReviewSettings(user)).toMatchObject({
			decisionModelId: null,
			threshold: 0.85,
			instructions: "",
		});
		await collections.agentReviewConfig.deleteMany({});
		await collections.agentReviewConfig.insertOne({ enabled: true } as never);
		expect((await getUserReviewSettings(user)).decisionModelId).toBeNull();
		expect(await collections.agentReviewUserSettings.countDocuments({})).toBe(0);
	});
});

describe("what the review service decides with", () => {
	it("is the user's own settings, on only while the administrator's switch is too", async () => {
		const other = new ObjectId();
		await setUp(user);
		expect(await effectiveReviewSettings(user)).toMatchObject({
			enabled: true,
			decisionModelId: "judge",
		});
		// Another user's settings are never used for this one.
		expect(await effectiveReviewSettings(other)).toMatchObject({ enabled: false });
		await setDeploymentReviewEnabled(false);
		expect((await effectiveReviewSettings(user)).enabled).toBe(false);
	});
});

describe("the kill switch", () => {
	it("is on unless exactly 'false'", () => {
		expect(autoPermissionsEnabled()).toBe(true);
		env.killSwitch = "";
		expect(autoPermissionsEnabled()).toBe(true);
		env.killSwitch = "false";
		expect(autoPermissionsEnabled()).toBe(false);
	});

	it("makes Auto's reviewer unavailable even with one configured", async () => {
		await setUp(user);
		expect((await autoApprovalAvailability(user)).available).toBe(true);
		env.killSwitch = "false";
		expect((await autoApprovalAvailability(user)).available).toBe(false);
	});

	it("is not available while the administrator's switch is off, or the user's reviewer is off or has no model", async () => {
		expect((await autoApprovalAvailability(user)).available).toBe(false);
		await setUp(user);
		await setDeploymentReviewEnabled(false);
		expect((await autoApprovalAvailability(user)).available).toBe(false);
		await setUp(user, { enabled: false, decisionModelId: null });
		expect((await autoApprovalAvailability(user)).available).toBe(false);
	});
});

describe("the review log", () => {
	it("is created with a 90-day TTL and the view's indexes", async () => {
		let indexes: Array<{ key: Record<string, number>; expireAfterSeconds?: number }> = [];
		for (let i = 0; i < 50 && indexes.length < 6; i++) {
			indexes = (await collections.agentReviewLog.indexes()) as typeof indexes;
			if (indexes.length < 6) await new Promise((r) => setTimeout(r, 100));
		}
		expect(indexes.find((x) => x.key.time === 1 && !x.key.deviceId)?.expireAfterSeconds).toBe(
			90 * 86400
		);
		const keys = indexes.map((x) => Object.keys(x.key).join(","));
		for (const k of ["time,_id", "deviceId,time", "outcome,time", "class,time", "userId,time"]) {
			expect(keys).toContain(k);
		}
	});

	it("caps the summary and lists newest first, filtered, with keyset paging", async () => {
		await appendReviewLog(entry({ summary: "x".repeat(SUMMARY_MAX + 50), time: new Date(1000) }));
		for (let i = 1; i <= 5; i++) {
			await appendReviewLog(
				entry({
					summary: `cmd ${i}`,
					time: new Date(1000 + i * 1000),
					outcome: i % 2 ? "allowed" : "escalated",
					class: i === 5 ? "outside" : "command",
					deviceId: i === 4 ? "d2" : "d1",
				})
			);
		}
		const first = await listReviewLog({ limit: 3 });
		expect(first.entries.map((e) => e.summary)).toEqual(["cmd 5", "cmd 4", "cmd 3"]);
		expect(first.next).not.toBeNull();
		const second = await listReviewLog({ limit: 3, before: first.next as Date });
		expect(second.entries.map((e) => e.summary.slice(0, 5))).toEqual(["cmd 2", "cmd 1", "xxxxx"]);
		expect(second.entries[2].summary).toHaveLength(SUMMARY_MAX);
		expect(second.next).toBeNull();

		expect((await listReviewLog({ outcome: "escalated" })).entries).toHaveLength(2);
		expect((await listReviewLog({ class: "outside" })).entries.map((e) => e.summary)).toEqual([
			"cmd 5",
		]);
		expect((await listReviewLog({ deviceId: "d2" })).entries.map((e) => e.summary)).toEqual([
			"cmd 4",
		]);
	});
});

describe("the device opt-out", () => {
	it("is read per device for its owner only", async () => {
		const owner = new ObjectId();
		const id = new ObjectId();
		await collections.codeDevices.insertOne({
			_id: id,
			userId: owner,
			machineId: `m-${id}`,
			neverReview: true,
		} as never);
		expect(await deviceOptedOut(owner, id.toString())).toBe(true);
		expect(await deviceOptedOut(new ObjectId(), id.toString())).toBe(false);
		expect(await deviceOptedOut(owner, "not-an-id")).toBe(false);
		await collections.codeDevices.updateOne({ _id: id }, { $set: { neverReview: false } });
		expect(await deviceOptedOut(owner, id.toString())).toBe(false);
		await collections.codeDevices.deleteOne({ _id: id });
	});
});

describe("the default policy text", () => {
	it("is what an empty one and every earlier default read as", () => {
		expect(isDefaultPolicy("  ")).toBe(true);
		for (const text of [DEFAULT_INSTRUCTIONS_WITH_CONTEXT, LEGACY_DEFAULT_INSTRUCTIONS]) {
			expect(isDefaultPolicy(text)).toBe(true);
		}
		expect(isDefaultPolicy(`${DEFAULT_INSTRUCTIONS} x`)).toBe(false);
	});
});
