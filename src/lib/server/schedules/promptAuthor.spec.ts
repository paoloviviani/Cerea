import { describe, expect, it } from "vitest";
import { promptIsPersons, promptWriterOf } from "./promptAuthor";

describe("whose words a schedule's prompt is (ADR 0156)", () => {
	it("follows the stamp when there is one", () => {
		expect(promptIsPersons({ kind: "chat", promptWrittenBy: "person" })).toBe(true);
		expect(promptIsPersons({ kind: "chat", promptWrittenBy: "chat" })).toBe(false);
		expect(promptIsPersons({ kind: "agent", promptWrittenBy: "agent" })).toBe(false);
		// the stamp wins over the creator
		expect(
			promptIsPersons({
				kind: "chat",
				createdBy: { kind: "chat", conversationId: "c", title: "t" },
				promptWrittenBy: "person",
			})
		).toBe(true);
	});
	it("reads an old chat schedule as the person's unless the assistant made it", () => {
		expect(promptIsPersons({ kind: "chat" })).toBe(true);
		expect(promptIsPersons({ kind: "chat", createdBy: { kind: "person" } })).toBe(true);
		expect(
			promptIsPersons({
				kind: "chat",
				createdBy: { kind: "chat", conversationId: "c", title: "t" },
			})
		).toBe(false);
	});
	it("never trusts an old agent schedule: an agent may have rewritten its prompt", () => {
		expect(promptIsPersons({ kind: "agent" })).toBe(false);
		expect(promptIsPersons({ kind: "agent", createdBy: { kind: "person" } })).toBe(false);
	});
});

describe("who wrote a prompt that is not a person's", () => {
	it("follows the stamp, else the creator", () => {
		expect(promptWriterOf({ promptWrittenBy: "chat" })).toBe("chat");
		expect(promptWriterOf({ promptWrittenBy: "agent" })).toBe("agent");
		expect(promptWriterOf({ createdBy: { kind: "chat", conversationId: "c", title: "t" } })).toBe(
			"chat"
		);
		expect(promptWriterOf({})).toBe("agent");
	});
});
