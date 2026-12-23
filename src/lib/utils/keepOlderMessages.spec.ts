import { describe, expect, it } from "vitest";
import { MessageElicitationUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";
import { keepOlderMessages } from "./keepOlderMessages.ts";

const msg = (id: string, from: "user" | "assistant", content = id): Message => ({
	id: `client-${id}-${Math.random()}`,
	machineMessageId: id,
	from,
	content,
	children: [],
});
const turn = (n: number) => [msg(`u${n}`, "user"), msg(`m${n}`, "assistant")];
const ids = (messages: Message[] | null) => messages?.map((m) => m.machineMessageId);

describe("keepOlderMessages", () => {
	it("keeps what is older than the newest page", () => {
		const shown = [...turn(1), ...turn(2)];
		const joined = keepOlderMessages(shown, [...turn(2), ...turn(3)]);

		expect(ids(joined)).toEqual(["u1", "m1", "u2", "m2", "u3", "m3"]);
		expect(joined?.[0]).toBe(shown[0]);
	});

	it("joins at the next prompt when the page starts in the middle of a turn", () => {
		const shown = [...turn(1), ...turn(2)];
		const joined = keepOlderMessages(shown, [msg("m1-step9", "assistant"), ...turn(2)]);

		expect(ids(joined)).toEqual(["u1", "m1", "u2", "m2"]);
		expect(joined?.[1]).toBe(shown[1]);
	});

	it.each([
		["nothing is shared", [...turn(1)], [...turn(3)]],
		["nothing is older", [...turn(2)], [...turn(2), ...turn(3)]],
		["a message is gone", [...turn(1), ...turn(2), ...turn(3)], [...turn(2)]],
		["the order differs", [...turn(1), ...turn(2)], [turn(2)[0], msg("other", "assistant")]],
		["a prompt says something else", [...turn(1), ...turn(2)], [msg("u2", "user", "changed")]],
	])("does not join when %s", (_, shown, fresh) => {
		expect(keepOlderMessages(shown, fresh)).toBeNull();
	});

	it("drops an older unanswered ask, which the page would bring back if it still waited", () => {
		const request = (id: string) => ({
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Request,
			request: { elicitationId: id },
		});
		const asked = {
			...msg("m1", "assistant"),
			updates: [
				request("waiting"),
				request("done"),
				{
					type: MessageUpdateType.Elicitation,
					subtype: MessageElicitationUpdateType.Resolved,
					elicitationId: "done",
				},
			] as Message["updates"],
		};

		const joined = keepOlderMessages([asked, ...turn(2)], turn(2));

		expect(JSON.stringify(joined?.[0].updates)).not.toContain("waiting");
		expect(joined?.[0].updates).toHaveLength(2);
	});
});
