/** A reply's drafts: the latest per item, bounded and paced, in this process or in Valkey. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { Bus, setBusForTests } from "#lib/server/bus/index.ts";
import { draftChannel } from "#lib/server/bus/channels.ts";
import { FakeHub, FakeTransport } from "#lib/server/bus/fakeTransport.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import {
	DRAFT_INTERVAL_MS,
	DRAFT_TTL_MS,
	MAX_DRAFTS_PER_REPLY,
	DRAFT_INTERVAL_CHARS,
	FOLLOW_TTL_MS,
	MAX_DRAFT_BYTES,
	clearDraft,
	followDrafts,
	publishDraft,
	readDrafts,
	type DraftTurn,
} from "./drafts.ts";

/** What was kept, without the time it was made at. */
const drafts = async (turn: DraftTurn) =>
	(await readDrafts(turn)).map(({ at: _at, ...draft }) => draft);
const artifact = (content: string, id = "call-1") => ({
	type: MessageUpdateType.ArtifactDraft as const,
	toolCallId: id,
	content,
});
const tool = (id: string) => ({
	type: MessageUpdateType.ToolDraft as const,
	toolCallId: id,
	name: "search",
	bytes: 3,
});

afterEach(() => {
	vi.useRealTimers();
	setBusForTests(undefined);
});

describe.each(["in this process", "in Valkey"])("drafts kept %s", (where) => {
	const valkey = where === "in Valkey";
	let hub: FakeHub;
	let bus: Bus;
	let turn: { conversationId: ObjectId; messageId: string };
	let unfollow: () => void;
	beforeEach(async () => {
		vi.useFakeTimers();
		hub = new FakeHub();
		const transport = new FakeTransport(hub);
		bus = new Bus(valkey ? transport : null);
		if (valkey) transport.setUp(true);
		setBusForTests(bus);
		turn = { conversationId: new ObjectId(), messageId: "m" };
		unfollow = followDrafts(turn);
		await vi.advanceTimersByTimeAsync(0);
	});

	it("keeps the latest of each item and rings without the text", async () => {
		const bell = vi.fn();
		bus.subscribe(draftChannel(turn.conversationId, "m"), bell);
		publishDraft(turn, artifact("secret one"));
		publishDraft(turn, tool("index-0"));
		await vi.advanceTimersByTimeAsync(DRAFT_INTERVAL_MS);
		publishDraft(turn, artifact("secret two"));
		await vi.advanceTimersByTimeAsync(0);
		expect(await drafts(turn)).toEqual(
			expect.arrayContaining([artifact("secret two"), tool("index-0")])
		);
		expect(bell).toHaveBeenCalled();
		expect(bell.mock.calls.flat()).toEqual([]);
		// The drafts, and that someone follows them.
		expect(hub.hashes.size).toBe(valkey ? 2 : 0);
	});

	it("writes an item at most once in the interval, and the last one follows", async () => {
		const bell = vi.fn();
		bus.subscribe(draftChannel(turn.conversationId, "m"), bell);
		for (const text of ["a", "ab", "abc"]) publishDraft(turn, artifact(text));
		await vi.advanceTimersByTimeAsync(0);
		expect(await drafts(turn)).toEqual([artifact("a")]);
		await vi.advanceTimersByTimeAsync(DRAFT_INTERVAL_MS);
		expect(await drafts(turn)).toEqual([artifact("abc")]);
		expect(bell).toHaveBeenCalledTimes(2);
	});

	it("bounds the text, the names and the number of items", async () => {
		publishDraft(turn, { ...artifact("é".repeat(MAX_DRAFT_BYTES)), title: "t".repeat(9000) });
		for (let i = 0; i < MAX_DRAFTS_PER_REPLY + 5; i++) publishDraft(turn, tool(`index-${i}`));
		await vi.advanceTimersByTimeAsync(0);
		const kept = await drafts(turn);
		expect(kept).toHaveLength(MAX_DRAFTS_PER_REPLY);
		const [first] = kept.filter((d) => d.type === MessageUpdateType.ArtifactDraft);
		expect(first).toMatchObject({ truncated: true });
		if (first.type !== MessageUpdateType.ArtifactDraft) return;
		expect(Buffer.byteLength(first.content)).toBeLessThanOrEqual(MAX_DRAFT_BYTES);
		expect(first.content.endsWith("é")).toBe(true);
		expect(first.title).toHaveLength(500);
	});

	it("says an artifact is cut when a pair lies just past the cap", async () => {
		publishDraft(turn, artifact(`${"a".repeat(MAX_DRAFT_BYTES)}😀`));
		await vi.advanceTimersByTimeAsync(0);
		expect(await drafts(turn)).toEqual([
			{ ...artifact("a".repeat(MAX_DRAFT_BYTES)), truncated: true },
		]);
	});

	it("does not call a whole text cut for the half it still waits on", async () => {
		publishDraft(turn, artifact(`${"a".repeat(MAX_DRAFT_BYTES)}${"😀"[0]}`));
		await vi.advanceTimersByTimeAsync(0);
		expect(await drafts(turn)).toEqual([artifact("a".repeat(MAX_DRAFT_BYTES))]);
	});

	it("forgets one item or the reply, with what was still waiting to be written", async () => {
		publishDraft(turn, artifact("a"));
		publishDraft(turn, artifact("ab"));
		publishDraft(turn, tool("index-0"));
		await vi.advanceTimersByTimeAsync(0);
		clearDraft(turn, "call-1");
		await vi.advanceTimersByTimeAsync(DRAFT_INTERVAL_MS);
		expect(await drafts(turn)).toEqual([tool("index-0")]);
		clearDraft(turn);
		await vi.advanceTimersByTimeAsync(0);
		expect(await drafts(turn)).toEqual([]);
	});

	it("lets a draft nobody cleared expire", async () => {
		publishDraft(turn, artifact("a"));
		await vi.advanceTimersByTimeAsync(DRAFT_TTL_MS + 1);
		expect(await drafts(turn)).toEqual([]);
	});

	it("writes nothing while nobody follows, and what it held back at once on a follow", async () => {
		unfollow();
		await vi.advanceTimersByTimeAsync(FOLLOW_TTL_MS + 1);
		publishDraft(turn, artifact("a"));
		publishDraft(turn, artifact("ab"));
		await vi.advanceTimersByTimeAsync(DRAFT_INTERVAL_MS);
		expect(await drafts(turn)).toEqual([]);
		unfollow = followDrafts(turn);
		await vi.advanceTimersByTimeAsync(0);
		expect(await drafts(turn)).toEqual([artifact("ab")]);
		unfollow();
	});

	it("goes on writing for a follower that stays", async () => {
		await vi.advanceTimersByTimeAsync(3 * FOLLOW_TTL_MS);
		publishDraft(turn, artifact("late"));
		await vi.advanceTimersByTimeAsync(0);
		expect(await drafts(turn)).toEqual([artifact("late")]);
		unfollow();
	});

	it("writes a long text less often, in proportion to its length", async () => {
		const long = (last: string) => "x".repeat(4 * DRAFT_INTERVAL_CHARS) + last;
		publishDraft(turn, artifact(long("1")));
		await vi.advanceTimersByTimeAsync(0);
		publishDraft(turn, artifact(long("2")));
		await vi.advanceTimersByTimeAsync(3 * DRAFT_INTERVAL_MS);
		expect(await drafts(turn)).toEqual([artifact(long("1"))]);
		await vi.advanceTimersByTimeAsync(DRAFT_INTERVAL_MS);
		expect(await drafts(turn)).toEqual([artifact(long("2"))]);
		clearDraft(turn);
		unfollow();
	});
});
