import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import {
	countBlobs,
	findBlobs,
	putBlob,
	removeBlobs,
	setUploadDate,
} from "#lib/server/blobs/testing.ts";
import { mergeChatUsers } from "#lib/server/identity/mergeChatUsers.ts";
import { USER_KEYED_COLLECTIONS } from "#lib/server/identity/userKeyedCollections.ts";
import { sweepOrphanAttachments } from "#lib/server/files/orphanAttachments.ts";
import {
	TOOL_RUNS_PAGE_SIZE,
	TOOL_RUN_MAX_RESULTS,
	addToolRunResult,
	createToolRun,
	deleteToolRun,
	deleteToolRunsOfUser,
	getToolRun,
	listToolRuns,
	readToolRunFile,
	readToolRunResult,
	resultKey,
	toolRunOwnerKey,
	normalizeOptions,
} from "./runs";

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	await cleanupTestData();
});

async function insertUser() {
	const doc = {
		_id: new ObjectId(),
		createdAt: new Date(),
		updatedAt: new Date(),
		name: "somebody",
		hfUserId: new ObjectId().toString(),
	};
	await collections.users.insertOne(doc as never);
	return doc._id;
}

const make = (userId: ObjectId, over: Partial<Parameters<typeof createToolRun>[0]> = {}) =>
	createToolRun({
		userId,
		tool: "transcription",
		name: "a.wav",
		mime: "audio/wav",
		bytes: new Uint8Array([1, 2, 3, 4]),
		options: { model: "whisper-1", language: "it" },
		producedBy: "whisper-1",
		payload: { text: "ciao", model: "whisper-1" },
		...over,
	});

const must = <T>(value: T | null | undefined): T => {
	if (value === null || value === undefined) throw new Error("expected a value");
	return value;
};

const OLD = () => new Date(Date.now() + 48 * 60 * 60 * 1000);

describe("Tools history entries", () => {
	it("creates an entry that owns its file and result in the chat blob store", async () => {
		const user = new ObjectId();
		const run = await make(user);
		const blobs = await findBlobs({ "metadata.conversation": toolRunOwnerKey(run._id) });
		expect(blobs.map((b) => b.filename).sort()).toEqual(
			[
				`${toolRunOwnerKey(run._id)}:file`,
				`${toolRunOwnerKey(run._id)}:result:${resultKey(normalizeOptions({ model: "whisper-1", language: "it" }))}`,
			].sort()
		);
		expect(run).toMatchObject({ name: "a.wav", size: 4, userId: user });
		expect([...must(await readToolRunFile(run))]).toEqual([1, 2, 3, 4]);
		expect((await readToolRunResult(run))?.payload).toEqual({ text: "ciao", model: "whisper-1" });
	});

	it("lists a user's entries of one tool, newest first, a page at a time", async () => {
		const user = new ObjectId();
		const other = new ObjectId();
		for (let i = 0; i < TOOL_RUNS_PAGE_SIZE + 3; i++) await make(user, { name: `f${i}.wav` });
		await make(user, { tool: "extraction", name: "doc.pdf" });
		await make(other, { name: "theirs.wav" });

		const first = await listToolRuns(user, "transcription");
		expect(first.runs).toHaveLength(TOOL_RUNS_PAGE_SIZE);
		expect(first.hasMore).toBe(true);
		expect(first.runs[0].name).toBe(`f${TOOL_RUNS_PAGE_SIZE + 2}.wav`);
		const second = await listToolRuns(user, "transcription", {
			before: must(first.runs.at(-1)).id,
		});
		expect(second.runs.map((r) => r.name)).toEqual(["f2.wav", "f1.wav", "f0.wav"]);
		expect(second.hasMore).toBe(false);
		expect((await listToolRuns(user, "extraction")).runs.map((r) => r.name)).toEqual(["doc.pdf"]);
	});

	it("opens an entry only for its owner", async () => {
		const user = new ObjectId();
		const run = await make(user);
		expect(await getToolRun(user, run._id.toString())).not.toBeNull();
		expect(await getToolRun(new ObjectId(), run._id.toString())).toBeNull();
		expect(await getToolRun(user, run._id.toString(), "extraction")).toBeNull();
		expect(await getToolRun(user, "not-an-id")).toBeNull();
	});

	it("keeps one result per option combination and replaces the same one", async () => {
		const user = new ObjectId();
		const run = await make(user);
		const withEnglish = await addToolRunResult(run, {
			options: { model: "whisper-1", language: "en" },
			producedBy: "whisper-1",
			payload: { text: "hello" },
		});
		expect(withEnglish.results).toHaveLength(2);
		const again = await addToolRunResult(withEnglish, {
			options: { model: "whisper-1", language: "en" },
			payload: { text: "hello again" },
		});
		expect(again.results).toHaveLength(2);
		const stored = must(await getToolRun(user, run._id.toString()));
		expect(stored.results).toHaveLength(2);
		expect(
			(
				await readToolRunResult(
					stored,
					resultKey(normalizeOptions({ model: "whisper-1", language: "en" }))
				)
			)?.payload.text
		).toBe("hello again");
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(run._id) })).toBe(3);
	});

	it("keeps every result that callers holding the same copy add at once", async () => {
		const user = new ObjectId();
		const run = await make(user);
		await Promise.all(
			["en", "fr", "de"].map((language) =>
				addToolRunResult(run, { options: { language }, payload: { text: language } })
			)
		);
		const stored = must(await getToolRun(user, run._id.toString()));
		expect(stored.results).toHaveLength(4);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(run._id) })).toBe(5);
	});

	it("drops the oldest result past the cap, with its blob", async () => {
		const user = new ObjectId();
		let run = await make(user, { options: { language: "l0" } });
		for (let i = 1; i <= TOOL_RUN_MAX_RESULTS; i++) {
			run = await addToolRunResult(run, {
				options: { language: `l${i}` },
				payload: { text: `t${i}` },
			});
		}
		expect(run.results).toHaveLength(TOOL_RUN_MAX_RESULTS);
		expect(
			await readToolRunResult(run, resultKey(normalizeOptions({ language: "l0" })))
		).toBeNull();
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(run._id) })).toBe(
			TOOL_RUN_MAX_RESULTS + 1
		);
	});

	it("deleting an entry removes its row, file, results and nothing else", async () => {
		const user = new ObjectId();
		const run = await make(user);
		const keep = await make(user, { name: "keep.wav" });
		const chat = new ObjectId().toString();
		await putBlob(`${chat}-x`, { conversation: chat });

		expect(await deleteToolRun(new ObjectId(), run._id.toString())).toBe(false);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(run._id) })).toBe(2);

		expect(await deleteToolRun(user, run._id.toString())).toBe(true);
		expect(await collections.toolRuns.countDocuments({ _id: run._id })).toBe(0);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(run._id) })).toBe(0);
		expect(await collections.toolRuns.countDocuments({ _id: keep._id })).toBe(1);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(keep._id) })).toBe(2);
		expect(await countBlobs({ "metadata.conversation": chat })).toBe(1);
		expect(await deleteToolRun(user, run._id.toString())).toBe(false);
	});

	it("deletes everything of one user and no other's", async () => {
		const gone = new ObjectId();
		const kept = new ObjectId();
		await make(gone);
		await make(gone);
		const theirs = await make(kept);
		expect(await deleteToolRunsOfUser(gone)).toBe(2);
		expect(await collections.toolRuns.countDocuments({ userId: gone })).toBe(0);
		expect(await countBlobs({ "metadata.toolRun": true })).toBe(2);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(theirs._id) })).toBe(2);
	});
});

describe("Tools history and the account", () => {
	it("account erasure removes the user's entries and files through the registry, in order", async () => {
		const gone = new ObjectId();
		const kept = new ObjectId();
		await make(gone);
		const theirs = await make(kept);
		const ctx = { conversationIds: [] };
		const bucket = USER_KEYED_COLLECTIONS.find((e) => e.name === "bucket:toolRunFiles");
		const rows = USER_KEYED_COLLECTIONS.find((e) => e.name === "toolRuns");
		if (!bucket || !rows) throw new Error("both must be registered");
		expect(USER_KEYED_COLLECTIONS.indexOf(bucket)).toBeLessThan(
			USER_KEYED_COLLECTIONS.indexOf(rows)
		);
		expect(await bucket.count?.(gone, ctx)).toBe(2);
		expect(await bucket.erase(gone, ctx)).toBe(2);
		expect(await rows.erase(gone, ctx)).toBe(1);
		expect(await collections.toolRuns.countDocuments({ userId: gone })).toBe(0);
		expect(await countBlobs({ "metadata.toolRun": true })).toBe(2);
		expect(await collections.toolRuns.countDocuments({ _id: theirs._id })).toBe(1);
	});

	it("a merge moves the stray's entries to the surviving account, files intact, and keeps the target's", async () => {
		const stray = await insertUser();
		const target = await insertUser();
		const moved = await make(stray, { name: "stray.wav" });
		const own = await make(target, { name: "own.wav" });

		const result = await mergeChatUsers(stray, target);
		expect(result.counts.toolRuns).toBe(1);

		const after = (await listToolRuns(target, "transcription")).runs.map((r) => r.name).sort();
		expect(after).toEqual(["own.wav", "stray.wav"]);
		expect(await collections.toolRuns.countDocuments({ userId: stray })).toBe(0);
		const row = must(await getToolRun(target, moved._id.toString()));
		expect([...must(await readToolRunFile(row))]).toEqual([1, 2, 3, 4]);
		expect((await readToolRunResult(row))?.payload.text).toBe("ciao");
		expect(await getToolRun(target, own._id.toString())).not.toBeNull();
	});
});

describe("Tools history and the orphan sweep", () => {
	it("removes a blob whose entry is gone, and leaves one whose entry exists", async () => {
		const user = await insertUser();
		const live = await make(user);
		const stray = new ObjectId();
		const id = await putBlob(`${toolRunOwnerKey(stray)}:file`, {
			conversation: toolRunOwnerKey(stray),
			toolRun: true,
		});
		await setUploadDate(id, new Date(Date.now() - 1000));

		await sweepOrphanAttachments(OLD());

		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(stray) })).toBe(0);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(live._id) })).toBe(2);
		expect(await collections.toolRuns.countDocuments({ _id: live._id })).toBe(1);
	});

	it("removes an entry whose owner is gone, with its files", async () => {
		const user = await insertUser();
		const live = await make(user);
		const orphan = await make(new ObjectId());

		await sweepOrphanAttachments(OLD());

		expect(await collections.toolRuns.countDocuments({ _id: orphan._id })).toBe(0);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(orphan._id) })).toBe(0);
		expect(await collections.toolRuns.countDocuments({ _id: live._id })).toBe(1);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(live._id) })).toBe(2);
	});

	it("does not touch a fresh entry or blob inside the grace period", async () => {
		const orphan = await make(new ObjectId());
		await sweepOrphanAttachments(new Date());
		expect(await collections.toolRuns.countDocuments({ _id: orphan._id })).toBe(1);
		expect(await countBlobs({ "metadata.conversation": toolRunOwnerKey(orphan._id) })).toBe(2);
	});

	it("clears what the first release's owner-scoped transcript cache left behind", async () => {
		await putBlob("tools-transcript:u1:abc", { toolsOwner: "u1", transcriptCache: true });
		await sweepOrphanAttachments(new Date());
		expect(await countBlobs({ "metadata.toolsOwner": { $exists: true } })).toBe(0);
		await removeBlobs({});
	});
});
