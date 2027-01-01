import { describe, expect, it } from "vitest";
import type { AgentStreamUpdate, AgentTranscriptUpdate } from "#lib/types/CodeAgent.ts";
import type { Message } from "#lib/types/Message.ts";
import { isConversationGenerationActive } from "#lib/utils/generationState.ts";
import { consumeAgentUpdates } from "#lib/utils/consumeAgentUpdates.ts";
import { AgentTimeline } from "./agentTimeline.ts";

const AT = "2026-01-01T00:00:00.000Z";

const message = (id: string, role: "user" | "assistant", text = "", updates: unknown[] = []) => ({
	message: {
		id,
		role,
		createdAt: AT,
		files: [],
		updates,
		parts: text ? [{ id: `${id}-p`, type: "text", text, complete: false }] : [],
	},
});

const state = (name: string) => ({ state: name, serverNow: 1 });

const approval = (approvalState: "pending" | "closed") => ({
	messageId: "a1",
	type: "approval",
	id: "perm-1",
	afterPart: 1,
	approval: { id: "perm-1", state: approvalState },
	web:
		approvalState === "pending"
			? { subtype: "request", request: { elicitationId: "perm-1" } }
			: { subtype: "resolved", elicitationId: "perm-1", action: "accept" },
});

function reader() {
	const timeline = new AgentTimeline();
	const messages: Message[] = [];
	async function fold(frames: AgentStreamUpdate[]) {
		await consumeAgentUpdates(
			(async function* () {
				yield* frames;
			})(),
			messages,
			{ isAborted: () => false, onAbort: () => {}, onTurnEvent: () => {} }
		);
	}
	return {
		timeline,
		messages,
		/** Applies one event and flushes; answers the frames given. */
		async take(event: string, data: object = {}) {
			const frames = [...timeline.apply(event, structuredClone(data) as never)];
			frames.push(...timeline.flush());
			await fold(frames);
			return frames;
		},
	};
}

const states = (m: Message | undefined) =>
	(m?.updates ?? []).flatMap((u) => (u.type === "turnState" ? [u.state] : []));

const transcript = (frames: AgentStreamUpdate[]) =>
	frames.filter((f): f is AgentTranscriptUpdate => f.type === "transcript");

describe("AgentTimeline", () => {
	it("opens an answer under a prompt, which the real one takes over", async () => {
		const r = reader();
		await r.take("message", message("u1", "user", "Go"));
		await r.take("state", state("running"));
		expect(r.messages.map((m) => m.from)).toEqual(["user", "assistant"]);
		const placeholder = r.messages[1];
		await r.take("message", message("a1", "assistant", "Sure"));
		expect(r.messages).toHaveLength(2);
		expect(r.messages[1]).toBe(placeholder);
		expect(placeholder.machineMessageId).toBe("a1");
		expect(states(placeholder)).toEqual(["running"]);
	});

	it("shows the engine's messages of one turn as one answer", async () => {
		const r = reader();
		await r.take("message", message("u1", "user", "Go"));
		await r.take("message", message("a1", "assistant", "One. "));
		await r.take("message", message("a2", "assistant", "Two."));
		expect(r.messages.map((m) => m.content)).toEqual(["Go", "One. Two."]);
	});

	it("sends again only the answer a delta is in", async () => {
		const r = reader();
		for (let i = 0; i < 50; i++) {
			await r.take("message", message(`u${i}`, "user", "Go"));
			await r.take("message", message(`a${i}`, "assistant", "Done"));
		}
		const before = r.messages.map((m) => m.content);
		const frames = await r.take("partDelta", { messageId: "a49", id: "a49-p", text: "!" });
		expect(transcript(frames)[0].messages.map((m) => m.message.content)).toEqual(["Done!"]);
		expect(r.messages.map((m) => m.content)).toEqual([...before.slice(0, -1), "Done!"]);
	});

	it("keeps a prompt that joined a running turn under it, and starts its answer apart", async () => {
		const r = reader();
		await r.take("message", message("u1", "user", "Go"));
		await r.take("message", message("a1", "assistant", "Working"));
		await r.take("state", state("running"));
		await r.take("message", message("u2", "user", "And tests"));
		expect(r.messages.map((m) => m.from)).toEqual(["user", "assistant", "user"]);
		expect(states(r.messages[1])).toEqual(["running"]);
		await r.take("message", message("a2", "assistant", "Tests too"));
		expect(r.messages.map((m) => m.content)).toEqual(["Go", "Working", "And tests", "Tests too"]);
		expect(states(r.messages[1])).toEqual([]);
		expect(states(r.messages[3])).toEqual(["running"]);
	});

	it("opens an answer under the last prompt of a history whose turn runs", async () => {
		const r = reader();
		r.timeline.apply("message", message("a1", "assistant", "Done"));
		r.timeline.apply("message", message("u2", "user", "Again"));
		r.timeline.apply("state", state("running"));
		await r.take("ready");
		expect(r.messages.map((m) => m.from)).toEqual(["assistant", "user", "assistant"]);
		expect(states(r.messages[2])).toEqual(["running"]);
	});

	it("waits under a prompt sent after a turn that ended", async () => {
		const r = reader();
		await r.take("message", message("u1", "user", "Go"));
		await r.take("message", message("a1", "assistant", "Done"));
		await r.take("state", state("done"));
		await r.take("message", message("u2", "user", "Again"));
		expect(r.messages).toHaveLength(3);
		await r.take("state", state("running"));
		expect(r.messages).toHaveLength(4);
		expect(states(r.messages[3])).toEqual(["running"]);
	});

	it.each([
		["stopped", true],
		["overtaken", false],
	])("leaves a prompt %s before any answer above the next one", async (_name, ended) => {
		const r = reader();
		await r.take("message", message("u1", "user", "Go"));
		await r.take("state", state("running"));
		if (ended) await r.take("state", state("done"));
		await r.take("message", message("u2", "user", "Again"));
		await r.take("state", state("running"));
		await r.take("message", message("a2", "assistant", "Yes"));
		expect(r.messages.filter((m) => m.content).map((m) => m.content)).toEqual([
			"Go",
			"Again",
			"Yes",
		]);
		expect(r.messages[r.messages.length - 1].content).toBe("Yes");
		expect(isConversationGenerationActive(r.messages)).toBe(true);
		await r.take("state", state("done"));
		expect(isConversationGenerationActive(r.messages)).toBe(false);
	});

	it("drops nothing on a first connect, and says reset after", async () => {
		const r = reader();
		expect(await r.take("reset")).toEqual([]);
		await r.take("message", message("u1", "user", "Go"));
		expect(await r.take("reset")).toEqual([{ type: "reset" }]);
		expect(r.messages).toEqual([]);
	});

	it("keeps an answered ask when the history is read again", async () => {
		const r = reader();
		await r.take("message", message("a1", "assistant", "Run it?"));
		await r.take("approval", approval("pending"));
		await r.take("approval", approval("closed"));
		await r.take("reset");
		await r.take("message", message("a1", "assistant", "Run it?"));
		const asks = (r.messages[0].updates ?? []).filter((u) => u.type === "elicitation");
		expect(asks.map((u) => u.subtype)).toEqual(["resolved"]);
	});

	it("tells each ask once", async () => {
		const r = reader();
		await r.take("message", message("a1", "assistant", "Run it?"));
		const first = transcript(await r.take("approval", approval("pending")));
		expect(first[0].asks?.map((a) => a.subtype)).toEqual(["request"]);
		const again = transcript(await r.take("approval", approval("pending")));
		expect(again[0].asks).toBeUndefined();
	});

	it("reports a compaction once", async () => {
		const r = reader();
		const update = { type: "compaction", id: "compaction:a1", afterPart: 0, web: { auto: true } };
		const first = await r.take("message", message("a1", "assistant", "Hi", [update]));
		expect(first).toContainEqual({ type: "compaction", auto: true });
		const again = await r.take("message", message("a1", "assistant", "Hi", [update]));
		expect(again.filter((f) => f.type === "compaction")).toEqual([]);
	});

	it("says what a page of the history holds before the stream says it is whole", async () => {
		const r = reader();
		await r.take("reset");
		await r.take("message", message("a1", "assistant", "Hi"));
		const frames = await r.take("ready", { hasMore: true, before: "a1" });
		expect(frames.map((f) => f.type)).toEqual(["historyMeta", "historyDone"]);
	});

	it("puts an ask that changed in the place of the card shown", async () => {
		const r = reader();
		await r.take("message", message("a1", "assistant", "Run it?"));
		const asked = (shown: string) => ({
			...approval("pending"),
			web: { subtype: "request", request: { elicitationId: "perm-1", shown } },
		});
		await r.take("approval", asked("one"));
		await r.take("approval", asked("two"));
		const cards = (r.messages[0].updates ?? []).flatMap((u) =>
			u.type === "elicitation" && u.subtype === "request" ? [u.request.shown] : []
		);
		expect(cards).toEqual(["two"]);
	});

	const looseAsk = (approvalState: "pending" | "closed") => {
		return { ...approval(approvalState), messageId: undefined };
	};
	const asksShown = (m: Message | undefined) =>
		(m?.updates ?? []).flatMap((u) => (u.type === "elicitation" ? [u.subtype] : []));

	it("leaves an ask of no message on the answer it first hung on", async () => {
		const r = reader();
		await r.take("message", message("u1", "user", "Go"));
		await r.take("message", message("a1", "assistant", "One"));
		await r.take("approval", looseAsk("pending"));
		await r.take("message", message("u2", "user", "Again"));
		await r.take("message", message("a2", "assistant", "Two"));
		await r.take("state", state("running"));
		expect(asksShown(r.messages[1])).toEqual(["request"]);
		expect(asksShown(r.messages[3])).toEqual([]);
		await r.take("approval", looseAsk("closed"));
		expect(asksShown(r.messages[1])).toEqual(["resolved"]);
		expect(asksShown(r.messages[3])).toEqual([]);
	});

	it("takes running off an answer that ended in the same paint as the next prompt", async () => {
		const r = reader();
		await r.take("message", message("u1", "user", "Go"));
		await r.take("message", message("a1", "assistant", "Done"));
		await r.take("state", state("running"));
		r.timeline.apply("state", state("done"));
		r.timeline.apply("message", structuredClone(message("u2", "user", "Again")));
		await r.take("state", state("running"));
		expect(r.messages.map((m) => m.from)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(states(r.messages[1])).toEqual([]);
		expect(states(r.messages[3])).toEqual(["running"]);
	});

	it("keeps the updates that did not change as text is added to their answer", async () => {
		const r = reader();
		const tool = {
			type: "tool",
			subtype: "call",
			id: "t1",
			afterPart: 1,
			tool: { uuid: "t1", call: { name: "bash", parameters: { command: "ls" } } },
		};
		await r.take("message", message("a1", "assistant", "Look", [tool]));
		await r.take("state", state("running"));
		const before = [...(r.messages[0].updates ?? [])];
		await r.take("partDelta", { messageId: "a1", id: "a1-p", text: " here" });
		const after = r.messages[0].updates ?? [];
		expect(r.messages[0].content).toBe("Look here");
		for (const type of ["tool", "turnState"]) {
			expect(after.find((u) => u.type === type)).toBe(before.find((u) => u.type === type));
		}
	});

	it("shows a user message that carries only files (such as a long paste chip)", async () => {
		const r = reader();
		await r.take("message", {
			message: {
				id: "u1",
				role: "user",
				createdAt: AT,
				messageId: "paste-1",
				parts: [],
				updates: [],
				files: [
					{
						fileId: "sha-1",
						name: "Pasted Content",
						mime: "application/vnd.chatui.clipboard",
						available: true,
					},
				],
			},
		});
		await r.take("message", message("a1", "assistant", "Got it."));
		expect(r.messages).toHaveLength(2);
		expect(r.messages[0]).toMatchObject({
			from: "user",
			content: "",
			machineMessageId: "u1",
			files: [{ name: "Pasted Content", mime: "application/vnd.chatui.clipboard" }],
		});
		expect(r.messages[1]).toMatchObject({ from: "assistant", content: "Got it." });
	});
});
