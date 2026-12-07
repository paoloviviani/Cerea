import { describe, expect, it } from "vitest";
import { artifactEditKey, collectArtifacts } from "./artifacts";
import type { Message } from "$lib/types/Message";

type M = Pick<Message, "id" | "from" | "content" | "oneVersionPerTurn" | "artifactEdits">;

const create = (content: string) =>
	`<artifact identifier="memo" type="markdown" title="Memo">${content}</artifact>`;
const update = (a: string, b: string) =>
	`<artifact identifier="memo" type="update"><old_str>${a}</old_str><new_str>${b}</new_str></artifact>`;
const edit = (id: string, content: string, extra: object = {}) => ({
	id,
	identifier: "memo",
	content,
	at: new Date(0),
	...extra,
});

describe("hand edits as user versions", () => {
	it("puts a hand edit between the answer's version and the next answer's", () => {
		const messages: M[] = [
			{
				id: "a1",
				from: "assistant",
				content: create("# One\n\nBody"),
				oneVersionPerTurn: true,
				artifactEdits: [edit("e1", "# One\n\nBody edited")],
			},
			{ id: "a2", from: "assistant", content: update("# One", "# Two"), oneVersionPerTurn: true },
		];
		const versions = collectArtifacts(messages).artifacts.get("memo")?.versions ?? [];
		expect(versions.map((v) => [v.version, v.author ?? "assistant", v.content])).toEqual([
			[1, "assistant", "# One\n\nBody"],
			[2, "user", "# One\n\nBody edited"],
			[3, "assistant", "# Two\n\nBody edited"],
		]);
		expect(versions[1].op).toBe("edit");
	});

	it("never merges the assistant's write into a user version of the same answer", () => {
		const messages: M[] = [
			{
				id: "a1",
				from: "assistant",
				content: create("x"),
				oneVersionPerTurn: true,
				artifactEdits: [edit("e1", "y")],
			},
		];
		expect(collectArtifacts(messages).artifacts.get("memo")?.versions ?? []).toHaveLength(2);
	});

	it("applies an edit once, and marks the label of one saved for the assistant's turn", () => {
		const messages: M[] = [
			{
				id: "a1",
				from: "assistant",
				content: create("x"),
				oneVersionPerTurn: true,
				artifactEdits: [edit("e1", "y", { beforeAssistant: true }), edit("e1", "y")],
			},
		];
		const versions = collectArtifacts(messages).artifacts.get("memo")?.versions ?? [];
		expect(versions).toHaveLength(2);
		expect(versions[1].beforeAssistant).toBe(true);
	});

	it("ignores an edit of an artifact that does not exist, and honours a deleted user version", () => {
		const messages: M[] = [
			{
				id: "a1",
				from: "assistant",
				content: "no artifact here",
				artifactEdits: [{ ...edit("e1", "z"), identifier: "ghost" }],
			},
			{
				id: "a2",
				from: "assistant",
				content: create("x"),
				oneVersionPerTurn: true,
				artifactEdits: [edit("e2", "y")],
			},
		];
		const pruned = new Set([artifactEditKey("a2", "e2")]);
		const registry = collectArtifacts(messages, undefined, pruned).artifacts;
		expect(registry.has("ghost")).toBe(false);
		const versions = registry.get("memo")?.versions ?? [];
		expect(versions[1].deleted).toBe(true);
		expect(versions[1].content).toBe("y");
	});
});
