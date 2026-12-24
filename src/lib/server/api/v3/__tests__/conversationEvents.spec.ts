/** The `conversation` event of `/api/v3/events`: moves, and the rings that send it at once. */
import { ObjectId } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));

/** The lifetime each stream was opened with. */
const lifetimes: number[] = [];
vi.mock("#lib/server/sse.ts", async (original) => {
	const real = await original<typeof import("#lib/server/sse.ts")>();
	return {
		...real,
		sseResponse: (...args: Parameters<typeof real.sseResponse>) => {
			lifetimes.push(args[2].lifetimeMs);
			return real.sseResponse(...args);
		},
	};
});

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { conversationOf, eventReader, twoUsers } = await import("./apiHarness.ts");
const { eventStream, streamLifetimeMs } = await import("../events.ts");
const { getBus } = await import("#lib/server/bus/index.ts");
const { chatsChannel } = await import("#lib/server/bus/channels.ts");
const { moveConversationToProject, removeFromProject } =
	await import("#lib/server/conversationProject.ts");
const { saveGeneratedTitle } = await import("#lib/server/conversationSettings.ts");
const { deleteProject } = await import("#lib/server/projectManage.ts");

afterEach(async () => {
	await cleanupTestData();
	await collections.projects.deleteMany({});
});

async function projectOf(userId: ObjectId) {
	const project = {
		_id: new ObjectId(),
		userId,
		name: "p",
		shares: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	};
	await collections.projects.insertOne(project as never);
	return project as never as Parameters<typeof deleteProject>[1];
}

function open(locals: App.Locals) {
	const stop = new AbortController();
	const request = new Request("http://localhost/api/v3/events", { signal: stop.signal });
	const reader = eventReader(eventStream(request, locals, { minGapMs: 20 }));
	return { ...reader, stop: () => stop.abort() };
}

function ringsFor(userId: ObjectId | string) {
	const rung = vi.fn();
	const off = getBus().subscribe(chatsChannel({ userId }), rung);
	return { rung, off };
}

describe("the stream's lifetime", () => {
	it("is spread, ten minutes at most", () => {
		expect(streamLifetimeMs(() => 0)).toBe(10 * 60_000);
		expect(streamLifetimeMs(() => 0.5)).toBe(9 * 60_000);
		expect(streamLifetimeMs(() => 1)).toBe(8 * 60_000);
	});

	it("is what each stream is opened with", async () => {
		const { owner } = await twoUsers();
		for (const [random, minutes] of [
			[0, 10],
			[0.5, 9],
		]) {
			const stop = new AbortController();
			const request = new Request("http://localhost/api/v3/events", { signal: stop.signal });
			eventStream(request, owner.locals, { random: () => random });
			stop.abort();
			expect(lifetimes.at(-1)).toBe(minutes * 60_000);
		}
	});
});

describe("conversation events", () => {
	it("says moved when a chat enters a project and when it leaves, at once", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		const project = await projectOf(owner.user._id);
		const stream = open(owner.locals);
		await stream.next();

		const moved = { event: "conversation", data: { conversationId: `${_id}`, change: "moved" } };
		await moveConversationToProject({
			locals: owner.locals,
			conversationId: `${_id}`,
			projectId: `${project._id}`,
		});
		// The list is otherwise read once a minute: only a ring brings this in time.
		expect(await stream.next()).toEqual(moved);
		await removeFromProject({ project, owned: true, user: owner.user }, `${_id}`);
		expect(await stream.next()).toEqual(moved);
		stream.stop();
	}, 20_000);

	it("hears a ring under the person key of a row's owner", async () => {
		const { owner } = await twoUsers();
		const user = { ...owner.user, gatewayUserId: "usr_events" };
		const _id = await conversationOf(owner, { userId: "usr_events" });
		const stream = open({ ...owner.locals, user });
		await stream.next();

		await saveGeneratedTitle(_id, { title: "Named" });
		expect(await stream.next()).toEqual({
			event: "conversation",
			data: { conversationId: `${_id}`, change: "renamed" },
		});
		stream.stop();
	}, 20_000);

	it("rings a member whose chat goes back to their list with a deleted project", async () => {
		const { owner, stranger } = await twoUsers();
		const project = await projectOf(owner.user._id);
		await conversationOf(stranger, { projectId: project._id });
		const { rung, off } = ringsFor(stranger.user._id);
		await deleteProject(owner.locals, project, false);
		off();
		expect(rung).toHaveBeenCalled();
	});

	it("rings when the chat page's own route deletes one", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		const route = await import("../../../../../routes/conversation/[id]/+server.ts");
		const { rung, off } = ringsFor(owner.user._id);
		await route.DELETE({ locals: owner.locals, params: { id: `${_id}` } } as never);
		off();
		expect(rung).toHaveBeenCalled();
	});
});
