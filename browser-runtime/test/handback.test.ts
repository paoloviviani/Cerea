import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { rig, type Rig } from "./helpers.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("hand back: the task takes back the tabs it owned, and only those", () => {
	let r: Rig;
	// The desktop panel's side, played by the test: every page has a panel id, and a tab that comes
	// back after a take-over is the same tab (same id), possibly on another address.
	const ids = new Map<Page, string>();
	let counter = 0;
	let comingBack: { id: string; url: string } | undefined;

	before(async () => {
		r = await rig({
			panelId: async (page) => {
				const known = ids.get(page);
				if (known) return known;
				const back = comingBack;
				comingBack = undefined;
				const id = back?.id ?? `T${++counter}`;
				if (back) await page.goto(back.url).catch(() => {});
				ids.set(page, id);
				return id;
			},
		});
	});
	after(() => r.close());

	// The browser context, taken once: asking the session for a page after a take-over would make it
	// open a fresh task page, which is not what the panel does when a tab comes back.
	let context!: BrowserContext;
	const taskPage = async () => (await r.session.withPage(async (page) => page))!;

	/** A new page for a tab the panel announces again after a hand-back. */
	async function tabComesBack(id: string, url: string): Promise<void> {
		comingBack = { id, url };
		const page = await context.newPage();
		// The runtime asks for the panel id only while a hand-back could give the tab back; otherwise
		// the tab is just there, on its address.
		if (comingBack) {
			comingBack = undefined;
			ids.set(page, id);
			await page.goto(url).catch(() => {});
		}
	}

	/** A task page and a tab of the user's, as they are before the take-over. */
	async function setUp(): Promise<{ taskId: string; userId: string; userUrl: string }> {
		await r.goto("/form");
		context = await r.session.withPage(async (_page, c) => c);
		const userUrl = `${r.fx.base}/title?t=Mine`;
		const user = await context.newPage();
		ids.set(user, "USER-1"); // the panel knows it too; the task never owned it
		await user.goto(userUrl);
		await sleep(250); // each page learns its panel id
		const task = await taskPage();
		const taskId = ids.get(task)!;
		assert.ok(taskId && taskId !== "USER-1");
		return { taskId, userId: "USER-1", userUrl };
	}

	/** What the app does at a take-over: the runtime sees every panel page close. */
	async function takeOver(): Promise<void> {
		r.session.driverChanged("user");
		for (const page of context.pages()) if (ids.has(page)) await page.close();
	}

	const mine = async () => (await r.tabs()).tabs.filter((t) => t.mine);

	it("an explicit hand-back gives the task its own page back, with no approval; the user's tabs stay theirs", async () => {
		const { taskId, userId, userUrl } = await setUp();
		await takeOver();
		r.session.driverChanged("agent", true);
		await tabComesBack(userId, userUrl);
		await tabComesBack(taskId, `${r.fx.base}/form`);
		await tabComesBack("OPENED-WHILE-DRIVING", `${r.fx.base}/title?t=Opened`);
		await sleep(300);
		const all = (await r.tabs()).tabs;
		assert.deepEqual(
			(await mine()).map((t) => t.url),
			[`${r.fx.base}/form`],
			"only the task's own page is its own again"
		);
		assert.ok(all.filter((t) => t.url.includes("/title")).every((t) => t.mine === false));
		// it works with no approval, on the same address, and there is nothing to report
		const snap = await r.snapshot();
		assert.equal(snap.url, `${r.fx.base}/form`);
		assert.ok(!/^moved:/m.test(snap.text));
		await r.session.endTask();
	});

	it("reports the new address when the user moved the task's page while they had the browser", async () => {
		const { taskId } = await setUp();
		await takeOver();
		r.session.driverChanged("agent", true);
		await tabComesBack(taskId, `${r.fx.base}/staff`);
		await sleep(300);
		assert.equal((await mine()).length, 1, "it is still taken back");
		const snap = await r.snapshot();
		assert.equal(snap.url, `${r.fx.base}/staff`);
		assert.match(
			snap.text,
			/^moved: the page was moved while the user had the browser: it was \S+\/form, it is now \S+\/staff$/m
		);
		assert.ok(!(await r.snapshot()).text.includes("moved:"), "said once");
		await r.session.endTask();
	});

	it("does not take the page back after a return to the agent that was not the user's hand-back (a timeout)", async () => {
		const { taskId } = await setUp();
		await takeOver();
		r.session.driverChanged("agent", false);
		await tabComesBack(taskId, `${r.fx.base}/form`);
		await sleep(300);
		assert.deepEqual(await mine(), []);
		// and a later explicit hand-back does not bring it back either
		r.session.driverChanged("user");
		r.session.driverChanged("agent", true);
		assert.deepEqual(await mine(), []);
		await r.session.endTask();
	});

	it("does not take the page back for another task: the first one ended", async () => {
		const { taskId } = await setUp();
		await takeOver();
		await r.session.endTask(); // the idle close, end_task or a new client
		r.session.driverChanged("agent", true);
		await tabComesBack(taskId, `${r.fx.base}/form`);
		await sleep(300);
		assert.deepEqual(await mine(), []);
	});

	it("takes a tab back once", async () => {
		const { taskId } = await setUp();
		await takeOver();
		r.session.driverChanged("agent", true);
		await tabComesBack(taskId, `${r.fx.base}/form`);
		await tabComesBack(taskId, `${r.fx.base}/form`); // a second page claiming the same tab
		await sleep(300);
		assert.equal((await mine()).length, 1);
		await r.session.endTask();
	});
});
