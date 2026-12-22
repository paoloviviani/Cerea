/* eslint-disable @typescript-eslint/no-non-null-assertion -- rows the test just wrote are there */
/**
 * The lease of a background task, as it sits on the row (ADR 0153): `runId` owns it, `heartbeatAt`
 * is its clock, `runs` counts the runs. Pins the on-disk shape the jobs module must keep.
 */
import { ObjectId } from "mongodb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import {
	claimResume,
	createTask,
	finishRun,
	heartbeat,
	markInterrupted,
	setTaskArchived,
	TaskLimitError,
} from "./store";
import { maxRunningTasksPerUser } from "./limits";

await ready;
const userId = new ObjectId();
// Sibling specs leave running rows behind in the shared database, and the sweep is global.
beforeEach(() => collections.backgroundTasks.deleteMany({}));
afterEach(() => collections.backgroundTasks.deleteMany({ userId }));

const start = () =>
	createTask({
		userId,
		conversationId: new ObjectId(),
		title: "t",
		task: "do it",
		tools: [],
	});
const stored = (id: ObjectId) => collections.backgroundTasks.findOne({ _id: id });

describe("a task's run lease", () => {
	it("starts with the run's id, a heartbeat and one run", async () => {
		const { task, runId } = await start();
		expect(await stored(task._id)).toMatchObject({ state: "running", runId, runs: 1 });
		expect((await stored(task._id))?.heartbeatAt).toBeInstanceOf(Date);
	});

	it("only the live run beats, and the beat moves the clock and carries progress", async () => {
		const { task, runId } = await start();
		const before = (await stored(task._id))!.heartbeatAt!;
		await new Promise((r) => setTimeout(r, 5));
		expect(await heartbeat(task._id, "another-run")).toBe(false);
		expect(await heartbeat(task._id, runId, { steps: 2 })).toBe(true);
		const after = await stored(task._id);
		expect(after!.heartbeatAt!.getTime()).toBeGreaterThan(before.getTime());
		expect(after!.progress).toEqual({ steps: 2 });
	});

	it("a finished run leaves no lease fields, and its late beat is refused", async () => {
		const { task, runId } = await start();
		await finishRun(task._id, runId, { state: "done", result: "ok" });
		const row = (await stored(task._id)) as Record<string, unknown>;
		expect(row.state).toBe("done");
		expect("runId" in row || "heartbeatAt" in row).toBe(false);
		expect(await heartbeat(task._id, runId)).toBe(false);
	});

	it("a resume takes a new run id and counts the run; a running task cannot be resumed", async () => {
		const { task, runId } = await start();
		expect(await claimResume(userId, task._id, [])).toBeNull();
		await finishRun(task._id, runId, { state: "done", result: "ok" });
		const next = await claimResume(userId, task._id, []);
		expect(next?.runId).not.toBe(runId);
		expect(await stored(task._id)).toMatchObject({ state: "running", runId: next?.runId, runs: 2 });
		expect(await heartbeat(task._id, runId)).toBe(false);
	});

	it("an archived task that cannot be resumed for want of room stays archived", async () => {
		const { task, runId } = await start();
		await finishRun(task._id, runId, { state: "done", result: "ok" });
		await setTaskArchived(userId, task._id, true);
		for (let i = 0; i < maxRunningTasksPerUser(); i += 1) await start();
		await expect(claimResume(userId, task._id, [])).rejects.toBeInstanceOf(TaskLimitError);
		const row = await stored(task._id);
		expect(row).toMatchObject({ state: "done", result: "ok" });
		expect(row?.archivedAt).toBeInstanceOf(Date);
	});

	it("the sweep takes a run whose heartbeat is older than the window, and clears its lease", async () => {
		const { task } = await start();
		const quiet = new Date(Date.now() - 10 * 60_000);
		await collections.backgroundTasks.updateOne(
			{ _id: task._id },
			{ $set: { heartbeatAt: quiet } }
		);
		const marked = await markInterrupted(120_000);
		expect(marked.filter((t) => String(t.userId) === String(userId)).map((t) => t._id)).toEqual([
			task._id,
		]);
		const row = (await stored(task._id)) as Record<string, unknown>;
		expect(row.state).toBe("interrupted");
		expect("runId" in row || "heartbeatAt" in row).toBe(false);
	});
});
