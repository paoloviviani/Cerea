import { describe, expect, it } from "vitest";
import type { ArtifactEdit, Message } from "$lib/types/Message";
import { userEditPlacements } from "./userEditCards";

const t = (s: string) => new Date(`2026-12-09T${s}Z`);
const edit = (id: string, at: string, extra: Partial<ArtifactEdit> = {}): ArtifactEdit => ({
	id,
	identifier: "notes",
	content: "# edited",
	at: t(at),
	...extra,
});
const msg = (id: string, from: Message["from"], at: string | undefined, extra = {}) => ({
	id,
	from,
	...(at ? { createdAt: t(at) } : {}),
	...extra,
});

function where(messages: Parameters<typeof userEditPlacements>[0]) {
	return Object.fromEntries(
		[...userEditPlacements(messages)].map(([anchor, cards]) => [
			anchor,
			cards.map((c) => c.edit.id),
		])
	);
}

describe("where an edit of a document shows in the chat", () => {
	it("right after its answer when nothing was written since", () => {
		expect(
			where([
				msg("u1", "user", "10:00:00"),
				msg("a1", "assistant", "10:00:05", { artifactEdits: [edit("e1", "10:05:00")] }),
			])
		).toEqual({ a1: ["e1"] });
	});

	it("before the next question when the user wrote again afterwards", () => {
		expect(
			where([
				msg("u1", "user", "10:00:00"),
				msg("a1", "assistant", "10:00:05", { artifactEdits: [edit("e1", "10:05:00")] }),
				msg("u2", "user", "10:10:00"),
				msg("a2", "assistant", "10:10:05"),
			])
		).toEqual({ a1: ["e1"] });
	});

	it("after the later turn when it was made after it, in time order", () => {
		expect(
			where([
				msg("u1", "user", "10:00:00"),
				msg("a1", "assistant", "10:00:05", {
					artifactEdits: [edit("e1", "10:05:00"), edit("e2", "10:20:00")],
				}),
				msg("u2", "user", "10:10:00"),
				msg("a2", "assistant", "10:10:05"),
			])
		).toEqual({ a1: ["e1"], a2: ["e2"] });
	});

	it("an edit saved for the assistant's turn follows the question that started it", () => {
		expect(
			where([
				msg("u1", "user", "10:00:00"),
				msg("a1", "assistant", "10:00:05", {
					artifactEdits: [edit("e1", "10:10:01", { beforeAssistant: true })],
				}),
				msg("u2", "user", "10:10:00"),
				msg("a2", "assistant", "10:10:00"),
			])
		).toEqual({ u2: ["e1"] });
	});

	it("a message without a time is newer than the edit; an edit without a time stays by its answer", () => {
		expect(
			where([
				msg("a1", "assistant", "10:00:05", { artifactEdits: [edit("e1", "10:05:00")] }),
				msg("u2", "user", undefined),
			])
		).toEqual({ a1: ["e1"] });
		expect(
			where([
				msg("a1", "assistant", "10:00:05", {
					artifactEdits: [{ ...edit("e1", "10:05:00"), at: "not a date" }],
				}),
				msg("u2", "user", "10:01:00"),
			])
		).toEqual({ a1: ["e1"] });
	});

	it("accepts times that came over the wire as strings", () => {
		expect(
			where([
				msg("a1", "assistant", undefined, {
					createdAt: "2026-12-09T10:00:05.000Z",
					artifactEdits: [{ ...edit("e1", "10:05:00"), at: "2026-12-09T10:05:00.000Z" }],
				}),
				{ id: "u2", from: "user", createdAt: "2026-12-09T10:10:00.000Z" } as never,
			])
		).toEqual({ a1: ["e1"] });
	});
});
