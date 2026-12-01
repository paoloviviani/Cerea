import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { rig, type Rig } from "./helpers.ts";

describe("a task page whose renderer crashed", () => {
	let r: Rig;
	before(async () => {
		r = await rig();
	});
	after(() => r.close());

	it("answers the next command with a clear error, once, then the task can open the page again", async () => {
		await r.goto("/form");
		// Chromium ends the renderer on purpose (the test's own doing; the runtime has no such command).
		await r.session.withPage(async (page, context) => {
			const cdp = await context.newCDPSession(page);
			const crashed = new Promise<void>((ok) => page.once("crash", () => ok()));
			await cdp.send("Page.crash").catch(() => {});
			await crashed;
		});
		const first = await r.call("snapshot");
		assert.equal(first.isError, true);
		const text = JSON.stringify(first.content);
		assert.match(text, /The page crashed/);
		assert.match(text, /reload it or open it again/);
		assert.match(text, /\/form/);
		// Said once: the task carries on on a fresh page and can open the address again.
		const again = await r.goto("/form");
		assert.match(again.text, /button "Save"/);
	});

	it("says nothing when no task page crashed", async () => {
		const snap = await r.goto("/form");
		assert.ok(snap.elements.length > 0);
	});
});
