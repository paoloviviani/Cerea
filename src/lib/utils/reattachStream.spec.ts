import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeReplyStream } from "#lib/components/__tests__/fakeReplyStream.ts";
import { consumeMessageUpdates, type ConsumeContext } from "#lib/utils/consumeMessageUpdates.ts";
import { reattachStream, type FollowEnd } from "#lib/utils/reattachStream.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";

beforeEach(() => {
	FakeReplyStream.reset();
	vi.stubGlobal("EventSource", FakeReplyStream);
});
afterEach(() => vi.unstubAllGlobals());

const reply = (content: string, materializedSeq?: number): Message => ({
	id: "a0",
	from: "assistant",
	content,
	materializedSeq,
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function follow(message: Message, extra: Partial<ConsumeContext> = {}) {
	const controller = new AbortController();
	const seen: { end?: FollowEnd; drawn: Array<number | undefined> } = { drawn: [] };
	const done = consumeMessageUpdates(
		reattachStream("c1", message, controller.signal, (end) => (seen.end = end)),
		message,
		{
			streamingMode: "raw",
			maxUpdateTime: -1,
			isAborted: () => controller.signal.aborted,
			onAbort: () => {},
			onStreamStart: () => {},
			onTitle: () => {},
			onError: () => {},
			eventNumber: message.materializedSeq ?? 0,
			onDrawn: (number) => seen.drawn.push(number),
			...extra,
		}
	);
	return { controller, seen, done, stream: FakeReplyStream.opened.at(-1) as FakeReplyStream };
}

describe("following a reply", () => {
	it("starts from the number the message holds its content up to", () => {
		const { stream, controller } = follow(reply("Hello", 7));
		expect(stream.url).toMatch(/\/api\/v3\/conversations\/c1\/messages\/a0\/events\?after=7$/);
		controller.abort();
	});

	it("neither doubles nor loses text over a reconnect in the middle of it", async () => {
		const message = reply("One ", 3);
		const { stream, done } = follow(message);
		stream.replay("One ");
		stream.delta("two ", 4);
		await tick();
		stream.fail("lost");
		// The new connection gives the parts again up to the number it was sent back, with no
		// number of its own, and goes on from there.
		stream.replay("One two ");
		stream.delta("three.", 5);
		await tick();
		stream.emit("end", { status: "done" });
		await done;
		expect(message.content).toBe("One two three.");
	});

	it("says the log is gone, so that the chat is read again", async () => {
		const { stream, seen, done } = follow(reply("Old", 2));
		stream.emit("events_expired", {});
		await done;
		expect(seen.end).toBe("expired");
		expect(stream.readyState).toBe(FakeReplyStream.CLOSED);
	});

	it("tells a refused stream from a lost connection", async () => {
		const { stream, seen, done } = follow(reply("", 0));
		stream.fail("lost");
		expect(seen.end).toBeUndefined();
		stream.fail("refused");
		await done;
		expect(seen.end).toBe("refused");
	});

	it("draws nothing buffered after a Stop, and names the number of what it did draw", async () => {
		const message = reply("", 0);
		let stopped = false;
		const { stream, seen, done, controller } = follow(message, {
			maxUpdateTime: 60_000,
			discardBuffered: () => stopped,
		});
		stream.replay("");
		stream.delta("Seen. ", 1);
		// A card flushes what is buffered; the next words wait in the buffer.
		stream.emit("title", { type: "title", title: { title: "T" }, id: "title", afterPart: 1 }, 2);
		stream.delta("Never shown.", 3);
		await tick();
		expect(message.content).toBe("Seen. ");
		stopped = true;
		controller.abort("stop");
		await done;
		expect(message.content).toBe("Seen. ");
		expect(seen.drawn.at(-1)).toBe(1);
		expect(message.updates?.some((u) => u.type === MessageUpdateType.Title)).toBe(true);
	});
});
