import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import ChatMessage from "./ChatMessage.svelte";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";

afterEach(async () => {
	await unmountRendered();
	vi.useRealTimers();
});

const call = {
	type: "tool",
	subtype: "call",
	uuid: "u1",
	call: { name: "bash", parameters: { command: "rm x" } },
};
const ask = {
	type: "elicitation",
	subtype: "request",
	toolUuid: "u1",
	request: {
		elicitationId: "e1",
		source: "assistant",
		server: "",
		mode: "form",
		message: "Run it?",
		fields: [],
	},
};

async function quietAfter(updates: unknown[]) {
	vi.useFakeTimers();
	await renderWithApp(ChatMessage, {
		message: { id: "m1", from: "assistant", content: "", children: [], updates },
		loading: true,
		isLast: true,
		readOnly: false,
	} as never);
	await vi.advanceTimersByTimeAsync(60_000);
	flushSync();
	return document.querySelector('[data-testid="silence-notice"]');
}

describe("the silence notice on a running turn", () => {
	it("shows when the model is quiet", async () => {
		expect(await quietAfter([call])).not.toBeNull();
	});

	it("does not show while the turn waits for the user's answer", async () => {
		expect(await quietAfter([call, ask])).toBeNull();
	});
});
