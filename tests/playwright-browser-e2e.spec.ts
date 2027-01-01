/**
 * The chat drives the Playwright browser end to end, with approvals (ADR 0144, #666 + #667).
 *
 * Stubbed between the chat and the page are only the model and the desktop app's window: a real
 * `galopin run --connectors-only`, paired to the app, with `galopin browser setup` and `enable` run as
 * the desktop app runs them (the real pinned `@playwright/mcp`, attached over a unix socket to a
 * headless Chromium, `standInApp.ts`), a local page with a form, and a scripted model that calls the
 * browser tools. What is read back is what the user sees (the
 * approval card, with its screenshot) and what the page's own server received.
 *
 * It also covers downloads into the conversation, uploads of a conversation file and of a shared
 * folder's file (`$file`, staging, approval), the one-browser lease (ADR 0144 §7), and "Allow again
 * in this task" across the entries of a list.
 *
 * It needs npm's registry (galopin installs `@playwright/mcp` from a lockfile)
 * so it skips in CI unless `E2E_PLAYWRIGHT_ENGINE=1` says the job has it.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_URL, type MockOpenAIControl } from "./fixtures";
import {
	playwrightEngineUnavailable,
	seedUser,
	startMachine,
	type Machine,
} from "./machineHarness";

const SERVER = "cerea-playwright";
// Refs of the page below on its first load in a browser, as @playwright/mcp numbers its snapshot
// (it walks the tree in order); a later load numbers them `f1e5` and so on.
const FIELD = "e5";
const SAVE = "e6";

/** The file the lab page offers: a real 1x1 PNG, bytes that are not valid UTF-8 (a text round trip would show). */
const REPORT_BYTES = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64"
);

interface PageServer {
	port: number;
	posts: string[];
	/** Every GET path the page's server saw, in order. */
	gets: string[];
	/** Files the lab page's own script read from its file input and sent back. */
	uploads: Array<{ name: string; bytes: Buffer }>;
	stop(): Promise<void>;
}

/**
 * A page with a text field, a Save button that POSTs, and a link to another origin (localhost, not
 * 127.0.0.1); and `/lab`, with a file to download and a file input whose script sends what the user
 * chose back to the server (`/upload`), so what the page received is read off its own server; and
 * `/entries`, a list whose `/entries/<n>` pages each have a POST form with Save and a plain Cancel.
 */
async function startPage(): Promise<PageServer> {
	const posts: string[] = [];
	const gets: string[] = [];
	const uploads: Array<{ name: string; bytes: Buffer }> = [];
	const server: Server = createServer((req, res) => {
		if (req.method === "POST") {
			const chunks: Buffer[] = [];
			req.on("data", (d: Buffer) => chunks.push(d));
			req.on("end", () => {
				const url = new URL(req.url ?? "/", "http://x");
				if (url.pathname === "/upload") {
					uploads.push({ name: url.searchParams.get("name") ?? "", bytes: Buffer.concat(chunks) });
					res.end("ok");
					return;
				}
				posts.push(Buffer.concat(chunks).toString("utf8"));
				res.setHeader("content-type", "text/html");
				res.end("<!doctype html><title>Saved</title><h1>Saved</h1>");
			});
			return;
		}
		const path = new URL(req.url ?? "/", "http://x").pathname;
		gets.push(path);
		const port = (server.address() as AddressInfo).port;
		if (path === "/files/report.png") {
			res.setHeader("content-type", "image/png");
			res.setHeader("content-disposition", 'attachment; filename="report.png"');
			res.end(REPORT_BYTES);
			return;
		}
		res.setHeader("content-type", "text/html");
		if (path === "/lab") {
			res.end(`<!doctype html><title>Lab</title><h1>Lab</h1>
<a href="/files/report.png" download>Download report</a>
<label>Attachment <input id="f" type="file"></label>
<p id="status">nothing sent</p>
<script>
document.getElementById("f").addEventListener("change", async (e) => {
	const f = e.target.files[0];
	if (!f) return;
	await fetch("/upload?name=" + encodeURIComponent(f.name), { method: "POST", body: f });
	document.getElementById("status").textContent = "sent " + f.name + " " + f.size;
});
</script>`);
			return;
		}
		if (path === "/entries") {
			const links = [1, 2, 3].map((n) => `<li><a href="/entries/${n}">Entry ${n}</a></li>`);
			res.end(`<!doctype html><title>Entries</title><h1>Entries</h1><ul>${links.join("")}</ul>`);
			return;
		}
		const entry = /^\/entries\/(\d+)$/.exec(path)?.[1];
		if (entry) {
			res.end(`<!doctype html><title>Entry ${entry}</title><h1>Entry ${entry}</h1>
<form method="POST" action="/entries/${entry}"><input type="hidden" name="entry" value="${entry}">
<button type="submit">Save</button> <button type="button">Cancel</button></form>`);
			return;
		}
		if (path === "/second") {
			res.end("<!doctype html><title>Second</title><h1>Second page</h1>");
			return;
		}
		res.end(`<!doctype html><title>Form page</title><h1>Contact</h1>
<form method="POST" action="/save"><label>Note <input name="note" type="text"></label><button type="submit">Save</button></form>
<a href="http://localhost:${port}/elsewhere">Other site</a>
<form method="POST" action="http://localhost:${port}/away"><button type="submit">Continue</button></form>`);
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	return {
		port: (server.address() as AddressInfo).port,
		posts,
		gets,
		uploads,
		stop: () => new Promise((ok) => server.close(() => ok())),
	};
}

interface ToolResult {
	name: string;
	content: string;
}

/** The tool calls the model has had answered in its latest request of a conversation, in order. */
async function toolResults(mock: MockOpenAIControl, conversationId: string): Promise<ToolResult[]> {
	const reqs = (await mock.requests()).filter(
		(r) => r.conversationId === conversationId && r.stream
	);
	const messages = (reqs.at(-1)?.body.messages ?? []) as Array<{
		role: string;
		content: unknown;
		tool_calls?: Array<{ id: string; function: { name: string } }>;
		tool_call_id?: string;
	}>;
	const names = new Map<string, string>();
	for (const m of messages) for (const c of m.tool_calls ?? []) names.set(c.id, c.function.name);
	return messages
		.filter((m) => m.role === "tool")
		.map((m) => ({
			name: names.get(m.tool_call_id ?? "") ?? "?",
			content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
		}));
}

test.describe("the chat drives the Playwright browser", () => {
	test.skip(playwrightEngineUnavailable() !== null, playwrightEngineUnavailable() ?? "");
	test.describe.configure({ timeout: 300_000 });

	let machine: Machine | null = null;
	let site: PageServer | null = null;
	test.afterEach(async () => {
		await machine?.stop();
		await site?.stop();
		machine = null;
		site = null;
	});

	async function pair(
		page: Page,
		db: import("mongodb").Db,
		sessionId: string,
		opts: { sharedFolder?: string } = {}
	) {
		const sub = `e2e-${randomUUID()}`;
		const userId = await seedUser(db, sessionId, sub);
		machine = await startMachine({
			sub,
			connectorsOnly: true,
			playwrightEngine: true,
			...(opts.sharedFolder ? { sharedFolder: opts.sharedFolder } : {}),
		});
		const pageServer = await startPage();
		site = pageServer;
		await expect
			.poll(async () => db.collection("codeDevices").findOne({ name: machine?.name }), {
				timeout: 30_000,
			})
			.not.toBeNull();
		const device = await db.collection("codeDevices").findOne({ name: machine?.name });
		const deviceId = String(device?._id);
		// A connectors-only computer pairs itself at its first hello: there is nothing to confirm.
		await expect
			.poll(
				async () => (await db.collection("codeDevices").findOne({ name: machine?.name }))?.status,
				{
					timeout: 30_000,
				}
			)
			.toBe("paired");
		// It paired itself, so its shared folders and browser start off until the user turns them on.
		await db.collection("connectorSwitches").insertOne({
			userId,
			on: [
				`local:${deviceId}:${SERVER}`,
				...(opts.sharedFolder ? [`local:${deviceId}:cerea-files`] : []),
			],
			off: [],
		} as never);
		await db
			.collection("settings")
			.updateOne({ userId }, { $set: { toolApprovalPolicy: "manual" } });
		return pageServer;
	}

	async function newChat(page: Page): Promise<string> {
		const res = await page.request.post(`${E2E_APP_URL}/conversation`, {
			headers: { origin: E2E_APP_URL, "content-type": "application/json" },
			data: { model: "test-org/test-model" },
		});
		const id = ((await res.json()) as { conversationId: string }).conversationId;
		await page.goto(`${E2E_APP_URL}/conversation/${id}`);
		return id;
	}

	let turnNo = 0;
	/** One user turn whose model makes these calls, then says `done`. */
	async function turn(
		page: Page,
		mock: MockOpenAIControl,
		conversationId: string,
		calls: Array<{ name: string; args: object }>,
		done: string
	) {
		turnNo += 1;
		await mock.setScenario(conversationId, {
			toolCalls: calls.map((c, i) => ({
				id: `call_${turnNo}_${i}`,
				name: c.name,
				arguments: JSON.stringify(c.args),
			})),
			content: [done],
			finishReason: "stop",
		});
		await page.getByPlaceholder("Ask anything").fill(`go ${turnNo}`);
		await page.getByRole("button", { name: "Send message" }).click();
	}

	// The browser's tools are in every turn and its switch is on from the start (ADR 0144): nothing
	// to load, and no `load_tools` call in the script.
	const loadBrowser = async (_page: Page, _mock: MockOpenAIControl, _id: string) => {};

	const card = (page: Page) => page.getByTestId("browse-approval");

	/** Navigate, snapshot, type and click Save: the script of the first two tests. */
	const formTurn = (port: number) => [
		{ name: "browser_navigate", args: { url: `http://127.0.0.1:${port}/` } },
		{ name: "browser_snapshot", args: {} },
		{ name: "browser_type", args: { element: "Note", target: FIELD, text: "hello" } },
		{ name: "browser_click", args: { element: "Save", target: SAVE } },
	];

	test("looking and typing do not ask; Save asks, with a screenshot, and approving posts", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const site = await pair(page, db, session.sessionId);
		const id = await newChat(page);
		await loadBrowser(page, mockOpenAI, id);

		await turn(page, mockOpenAI, id, formTurn(site.port), "Saved it.");
		await expect(card(page)).toBeVisible({ timeout: 90_000 });
		// One card, for Save: the screenshot of the target is on it, and nothing was posted yet.
		await expect(card(page)).toHaveCount(1);
		await expect(page.getByTestId("browse-approval-screenshot")).toBeVisible();
		await expect(page.getByTestId("browse-approval-url")).toContainText(`127.0.0.1:${site.port}`);
		expect(site.posts).toEqual([]);

		await page.getByRole("button", { name: "Allow this action" }).click();
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
			"Saved it.",
			{ timeout: 90_000 }
		);
		await expect.poll(() => site.posts, { timeout: 15_000 }).toEqual(["note=hello"]);

		// What the model is offered (the connector is loaded by now): the engine's tools, never the three
		// the ceiling takes out.
		const lastRequest = (await mockOpenAI.requests())
			.filter((r) => r.conversationId === id && r.stream)
			.at(-1);
		const offered = new Set(
			((lastRequest?.body.tools ?? []) as Array<{ function: { name: string } }>).map(
				(t) => t.function.name
			)
		);
		for (const name of [
			"browser_navigate",
			"browser_snapshot",
			"browser_click",
			"browser_evaluate",
		])
			expect(offered, `offered tools: ${[...offered].join(", ")}`).toContain(name);
		for (const name of ["browser_run_code_unsafe", "browser_network_request", "browser_close"])
			expect(offered).not.toContain(name);

		const results = (await toolResults(mockOpenAI, id)).filter((r) =>
			r.name.startsWith("browser_")
		);
		expect(results.map((r) => r.name)).toEqual([
			"browser_navigate",
			"browser_snapshot",
			"browser_type",
			"browser_click",
		]);
		for (const r of results) expect(r.content, r.name).not.toMatch(/refus|not allowed|denied/i);
	});

	test("declining Save: nothing is posted, the model gets a tool error and the turn goes on", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const site = await pair(page, db, session.sessionId);
		const id = await newChat(page);
		await loadBrowser(page, mockOpenAI, id);
		await turn(page, mockOpenAI, id, formTurn(site.port), "Carried on after the refusal.");
		await expect(card(page)).toBeVisible({ timeout: 90_000 });
		await page.getByRole("button", { name: "Deny" }).click();
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
			"Carried on after the refusal.",
			{ timeout: 90_000 }
		);
		expect(site.posts).toEqual([]);
		const click = (await toolResults(mockOpenAI, id)).find((r) => r.name === "browser_click");
		expect(click?.content).toBeTruthy();
		expect(click?.content).toMatch(/declin|denied|refus|not allowed|did not allow/i);
	});

	test("browser_evaluate asks once per chat; a link to another origin does not, a form sent there does", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const site = await pair(page, db, session.sessionId);
		const id = await newChat(page);
		await loadBrowser(page, mockOpenAI, id);
		const evaluate = { name: "browser_evaluate", args: { function: "() => document.title" } };
		const open = { name: "browser_navigate", args: { url: `http://127.0.0.1:${site.port}/` } };

		await turn(page, mockOpenAI, id, [open, evaluate], "First evaluate done.");
		await expect(card(page)).toBeVisible({ timeout: 90_000 });
		await expect(page.getByTestId("browse-approval-reason")).toBeVisible();
		await page.getByRole("button", { name: "Allow scripts in this chat" }).click();
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
			"First evaluate done.",
			{ timeout: 90_000 }
		);

		// The same chat: no card this time, the turn runs to its end.
		await turn(page, mockOpenAI, id, [evaluate], "Second evaluate done.");
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
			"Second evaluate done.",
			{ timeout: 90_000 }
		);
		await expect(card(page)).toHaveCount(0);
		const second = (await toolResults(mockOpenAI, id)).filter((r) => r.name === "browser_evaluate");
		expect(second.at(-1)?.content).toContain("Form page");

		// A form sent to another origin asks, and a link to it does not. Refs are numbered afresh on
		// each navigation (`e7` the first time, `f1e7` the second), so they are read from the snapshot
		// the model was actually given.
		await turn(page, mockOpenAI, id, [open, { name: "browser_snapshot", args: {} }], "Looked.");
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("Looked.", {
			timeout: 90_000,
		});
		const snapshot = (await toolResults(mockOpenAI, id))
			.filter((r) => r.name === "browser_snapshot")
			.at(-1)?.content;
		const linkRef = /link "Other site" \[ref=([^\]]+)\]/.exec(snapshot ?? "")?.[1];
		expect(linkRef, snapshot).toBeTruthy();
		const sendRef = /button "Continue" \[ref=([^\]]+)\]/.exec(snapshot ?? "")?.[1];
		expect(sendRef, snapshot).toBeTruthy();
		await turn(
			page,
			mockOpenAI,
			id,
			[{ name: "browser_click", args: { element: "Continue", target: sendRef } }],
			"Form handled."
		);
		await expect(card(page)).toBeVisible({ timeout: 90_000 });
		await expect(page.getByTestId("browse-approval")).toContainText("localhost");
		await expect(page.getByTestId("browse-approval-reason")).toContainText(
			"It sends a form to another site."
		);
		await page.getByRole("button", { name: "Deny" }).click();
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
			"Form handled.",
			{ timeout: 90_000 }
		);
		expect(site.gets).not.toContain("/elsewhere");

		await turn(
			page,
			mockOpenAI,
			id,
			[{ name: "browser_click", args: { element: "Other site", target: linkRef } }],
			"Link handled."
		);
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
			"Link handled.",
			{ timeout: 90_000 }
		);
		await expect(card(page)).toHaveCount(0);
		await expect.poll(() => site.gets, { timeout: 15_000 }).toContain("/elsewhere");
	});

	/** The ref of the first line of a snapshot that matches, as @playwright/mcp printed it. */
	const refOf = (snapshot: string | undefined, line: RegExp): string => {
		const hit = (snapshot ?? "").split("\n").find((l) => line.test(l));
		const ref = /\[ref=([^\]]+)\]/.exec(hit ?? "")?.[1];
		expect(ref, `no ref for ${line} in:\n${snapshot}`).toBeTruthy();
		return ref ?? "";
	};

	const lastAssistant = (page: Page) => page.locator('[data-message-role="assistant"]').last();

	/** The latest result of a tool in a conversation. */
	const resultOf = async (mock: MockOpenAIControl, id: string, name: string) =>
		(await toolResults(mock, id)).filter((r) => r.name === name).at(-1)?.content ?? "";

	/** Opens the lab page and reads the refs of its download link and file input. */
	async function openLab(page: Page, mock: MockOpenAIControl, id: string, port: number) {
		await turn(
			page,
			mock,
			id,
			[
				{ name: "browser_navigate", args: { url: `http://127.0.0.1:${port}/lab` } },
				{ name: "browser_snapshot", args: {} },
			],
			"Opened the lab."
		);
		await expect(lastAssistant(page)).toContainText("Opened the lab.", { timeout: 90_000 });
		const snapshot = await resultOf(mock, id, "browser_snapshot");
		return {
			link: refOf(snapshot, /link "Download report"/),
			input: refOf(snapshot, /button "Attachment"/),
		};
	}

	/** Attaches a file to the next message of the open conversation. */
	async function attach(page: Page, name: string, buffer: Buffer) {
		await page.getByLabel("Upload file").setInputFiles({ name, mimeType: "text/plain", buffer });
		await expect(page.getByText(name).first()).toBeVisible();
	}

	const attachedBytes = Buffer.from("Ciao dal chat: perché ✓ 12345\n", "utf8");

	test("a download the model clicks arrives in the conversation, and the model is told", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const site = await pair(page, db, session.sessionId);
		const id = await newChat(page);
		await loadBrowser(page, mockOpenAI, id);
		const { link } = await openLab(page, mockOpenAI, id, site.port);

		await turn(
			page,
			mockOpenAI,
			id,
			[{ name: "browser_click", args: { element: "Download report", target: link } }],
			"Downloaded it."
		);
		// The gate may ask for a download: approve if it does (what it asked is asserted below).
		const asked = await Promise.race([
			card(page)
				.waitFor({ timeout: 90_000 })
				.then(() => true),
			lastAssistant(page)
				.getByText("Downloaded it.")
				.waitFor({ timeout: 90_000 })
				.then(() => false),
		]);
		if (asked) {
			await expect(page.getByTestId("browse-approval-reason")).toBeVisible();
			await page.getByRole("button", { name: "Allow this action" }).click();
		}
		await expect(lastAssistant(page)).toContainText("Downloaded it.", { timeout: 90_000 });
		expect(site.gets).toContain("/files/report.png");

		// The file is on the assistant's message, in the attachment store, with exactly its bytes.
		const conv = await db
			.collection("conversations")
			.findOne({ _id: new (await import("mongodb")).ObjectId(id) });
		const files = (
			(conv?.messages ?? []) as Array<{ files?: Array<{ name: string; value: string }> }>
		)
			.flatMap((m) => m.files ?? [])
			.filter((f) => f.name === "report.png");
		expect(files, JSON.stringify(conv?.messages)).toHaveLength(1);
		const served = await page.request.get(
			`${E2E_APP_URL}/conversation/${id}/output/${files[0].value}`
		);
		expect(served.status()).toBe(200);
		expect(Buffer.from(await served.body()).equals(REPORT_BYTES)).toBe(true);

		// ...and the result the model read names it.
		const click = await resultOf(mockOpenAI, id, "browser_click");
		expect(click).toContain("report.png");
		expect(click).toMatch(/saved to this conversation/i);
	});

	test("upload from the conversation: the card says upload, approving sends the exact bytes, declining sends nothing", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const site = await pair(page, db, session.sessionId);
		const id = await newChat(page);
		await loadBrowser(page, mockOpenAI, id);
		const { input } = await openLab(page, mockOpenAI, id, site.port);

		// The model is told how to name a file of the conversation.
		const offered = (
			((await mockOpenAI.requests()).filter((r) => r.conversationId === id && r.stream).at(-1)?.body
				.tools ?? []) as Array<{ function: { name: string; description?: string } }>
		).find((t) => t.function.name === "browser_file_upload");
		expect(offered?.function.description).toContain('{"$file":');

		await attach(page, "fixture-note.txt", attachedBytes);
		await turn(
			page,
			mockOpenAI,
			id,
			[
				{ name: "browser_click", args: { element: "Attachment", target: input } },
				{
					name: "browser_file_upload",
					args: { paths: [{ $file: "fixture-note.txt" }] },
				},
			],
			"Upload handled."
		);
		await expect(card(page)).toBeVisible({ timeout: 90_000 });
		await expect(card(page)).toHaveCount(1);
		await expect(
			page
				.getByTestId("approval-title")
				.filter({ hasText: /Upload "fixture-note\.txt" from this conversation to 127\.0\.0\.1/ })
		).toBeVisible();
		await expect(page.getByTestId("browse-approval-reason")).toContainText(
			"It sends a file from this chat to a website."
		);
		expect(site.uploads).toEqual([]);
		await page.getByRole("button", { name: "Allow this action" }).click();
		await expect(lastAssistant(page)).toContainText("Upload handled.", { timeout: 90_000 });
		await expect.poll(() => site.uploads.length, { timeout: 15_000 }).toBe(1);
		expect(site.uploads[0].name).toBe("fixture-note.txt");
		expect(site.uploads[0].bytes.equals(attachedBytes)).toBe(true);
		expect(await resultOf(mockOpenAI, id, "browser_file_upload")).not.toMatch(
			/refus|not allowed|denied/i
		);

		// The same reference written as a string (a model held to the tool's string schema), declined.
		await turn(
			page,
			mockOpenAI,
			id,
			[
				{ name: "browser_click", args: { element: "Attachment", target: input } },
				{
					name: "browser_file_upload",
					args: { paths: ['{"$file": "fixture-note.txt"}'] },
				},
			],
			"Second upload handled."
		);
		await expect(card(page)).toBeVisible({ timeout: 90_000 });
		await expect(
			page
				.getByTestId("approval-title")
				.filter({ hasText: /Upload "fixture-note\.txt" from this conversation/ })
		).toBeVisible();
		await page.getByRole("button", { name: "Deny" }).click();
		await expect(lastAssistant(page)).toContainText("Second upload handled.", { timeout: 90_000 });
		expect(site.uploads).toHaveLength(1);
		expect(await resultOf(mockOpenAI, id, "browser_file_upload")).toMatch(
			/declin|denied|refus|not allowed|did not allow/i
		);
	});

	test("upload from a shared folder is staged and sent; a path outside is refused before any card", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const shared = realpathSync(mkdtempSync(join(tmpdir(), "pw-shared-")));
		const outside = realpathSync(mkdtempSync(join(tmpdir(), "pw-outside-")));
		try {
			const sharedBytes = Buffer.concat([
				Buffer.from("from the shared folder\n"),
				Buffer.from([0, 255, 128]),
			]);
			writeFileSync(join(shared, "shared-note.bin"), sharedBytes);
			writeFileSync(join(outside, "secret.txt"), "must never reach the page\n");
			const site = await pair(page, db, session.sessionId, { sharedFolder: shared });
			const id = await newChat(page);
			await loadBrowser(page, mockOpenAI, id);
			const { input } = await openLab(page, mockOpenAI, id, site.port);

			await turn(
				page,
				mockOpenAI,
				id,
				[
					{ name: "browser_click", args: { element: "Attachment", target: input } },
					{ name: "browser_file_upload", args: { paths: [join(outside, "secret.txt")] } },
				],
				"Outside handled."
			);
			await expect(lastAssistant(page)).toContainText("Outside handled.", { timeout: 90_000 });
			await expect(card(page)).toHaveCount(0);
			expect(await resultOf(mockOpenAI, id, "browser_file_upload")).toContain(
				"Only files inside a folder the user shares"
			);
			expect(site.uploads).toEqual([]);

			// The file chooser is still open: the shared file goes to it, after the user's yes.
			await turn(
				page,
				mockOpenAI,
				id,
				[{ name: "browser_file_upload", args: { paths: [join(shared, "shared-note.bin")] } }],
				"Shared handled."
			);
			await expect(card(page)).toBeVisible({ timeout: 90_000 });
			await expect(
				page
					.getByTestId("approval-title")
					.filter({ hasText: /Upload .*shared-note\.bin.* from your computer to 127\.0\.0\.1/ })
			).toBeVisible();
			expect(site.uploads).toEqual([]);
			await page.getByRole("button", { name: "Allow this action" }).click();
			await expect(lastAssistant(page)).toContainText("Shared handled.", { timeout: 90_000 });
			await expect.poll(() => site.uploads.length, { timeout: 15_000 }).toBe(1);
			expect(site.uploads[0].name).toBe("shared-note.bin");
			expect(site.uploads[0].bytes.equals(sharedBytes)).toBe(true);
		} finally {
			rmSync(shared, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("one browser per computer: a second chat is told it is busy, dispatches nothing, and works once the first ends", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const site = await pair(page, db, session.sessionId);
		const first = await newChat(page);
		await loadBrowser(page, mockOpenAI, first);
		// The first chat's turn stops at Save's card: it is mid-run, holding the browser.
		await turn(page, mockOpenAI, first, formTurn(site.port), "First finished.");
		await expect(card(page)).toBeVisible({ timeout: 90_000 });

		const other = await page.context().newPage();
		try {
			const second = await newChat(other);
			await loadBrowser(other, mockOpenAI, second);
			const gate = {
				name: "browser_navigate",
				args: { url: `http://127.0.0.1:${site.port}/second` },
			};
			await turn(other, mockOpenAI, second, [gate], "Second tried.");
			await expect(lastAssistant(other)).toContainText("Second tried.", { timeout: 90_000 });
			const busy = await resultOf(mockOpenAI, second, "browser_navigate");
			expect(busy).toContain(`The browser on ${machine?.name} is busy`);
			expect(site.gets).not.toContain("/second");
			await expect(card(other)).toHaveCount(0);

			// The first run ends (the user decides on its card)...
			await page.getByRole("button", { name: "Deny" }).click();
			await expect(lastAssistant(page)).toContainText("First finished.", { timeout: 90_000 });

			// ...and the browser is free for the second.
			await turn(other, mockOpenAI, second, [gate], "Second worked.");
			await expect(lastAssistant(other)).toContainText("Second worked.", { timeout: 90_000 });
			expect(await resultOf(mockOpenAI, second, "browser_navigate")).not.toContain("is busy");
			expect(site.gets).toContain("/second");
		} finally {
			await other.close();
		}
	});

	test("'Allow again in this task' covers the same button on the next entry, until the turn ends", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const site = await pair(page, db, session.sessionId);
		const id = await newChat(page);
		await loadBrowser(page, mockOpenAI, id);
		const open = (path: string) => ({
			name: "browser_navigate",
			args: { url: `http://127.0.0.1:${site.port}${path}` },
		});
		// Selectors, not refs: refs are numbered afresh on every navigation.
		const press = (label: string, n: number) => ({
			name: "browser_click",
			args: { element: `${label} on entry ${n}`, target: `text=${label}` },
		});

		await turn(
			page,
			mockOpenAI,
			id,
			[
				open("/entries"),
				open("/entries/1"),
				press("Save", 1),
				open("/entries/2"),
				press("Save", 2),
				open("/entries/2"),
				press("Cancel", 2),
			],
			"Saved two entries."
		);
		await expect(card(page)).toBeVisible({ timeout: 90_000 });
		expect(site.posts).toEqual([]);
		await page.getByRole("button", { name: "Allow again in this task" }).click();
		// No second card: the turn would wait on it and never reach its answer.
		await expect(lastAssistant(page)).toContainText("Saved two entries.", { timeout: 90_000 });
		await expect(card(page)).toHaveCount(0);
		await expect.poll(() => site.posts, { timeout: 15_000 }).toEqual(["entry=1", "entry=2"]);
		const clicks = (await toolResults(mockOpenAI, id)).filter((r) => r.name === "browser_click");
		expect(clicks).toHaveLength(3);
		for (const r of clicks) expect(r.content).not.toMatch(/refus|not allowed|denied/i);

		// The next user turn is another task: the same button asks again.
		await turn(
			page,
			mockOpenAI,
			id,
			[open("/entries/3"), press("Save", 3)],
			"Carried on after the refusal."
		);
		await expect(card(page)).toBeVisible({ timeout: 90_000 });
		await page.getByRole("button", { name: "Deny" }).click();
		await expect(lastAssistant(page)).toContainText("Carried on after the refusal.", {
			timeout: 90_000,
		});
		expect(site.posts).toEqual(["entry=1", "entry=2"]);
		expect(await resultOf(mockOpenAI, id, "browser_click")).toMatch(
			/declin|denied|refus|not allowed|did not allow/i
		);
	});

	test("the engine's entry in mcp.json lists no excluded tool", async ({ page, db, session }) => {
		const root = await pair(page, db, session.sessionId).then(() => machine?.root ?? "");
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const cfg = JSON.parse(readFileSync(join(root, "state", "mcp.json"), "utf8")) as {
			mcpServers: Record<string, { allowedTools: string[] }>;
		};
		const allowed = cfg.mcpServers[SERVER].allowedTools;
		expect(allowed).toContain("browser_click");
		for (const name of ["browser_run_code_unsafe", "browser_network_request", "browser_close"])
			expect(allowed).not.toContain(name);
	});
});
