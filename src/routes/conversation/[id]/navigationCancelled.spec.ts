import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The chat page tells a cancelled navigation apart by Kit's message: pin it to the installed Kit. */
describe("a cancelled navigation", () => {
	it("is rejected by Kit with the text the chat page looks for", () => {
		const kit = readFileSync("node_modules/@sveltejs/kit/src/runtime/client/client.js", "utf8");
		const page = readFileSync("src/routes/conversation/[id]/+page.svelte", "utf8");
		expect(kit).toContain("new Error('navigation cancelled')");
		expect(page).toContain('err.message !== "navigation cancelled"');
	});
});
