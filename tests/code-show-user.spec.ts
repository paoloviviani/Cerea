/**
 * An agent shows the user what it made (`show_user`): the card in the agent's
 * transcript is the chat's own artifact card, the click opens the chat's own
 * panel beside it with the sandboxed, no-network preview, the card is still
 * there after a reload, and a galopin without the capability shows nothing new.
 *
 * Hermetic: a `FakeMachine` plays galopin at the protocol level (the tool's own
 * answer, the `presented` field on the tool part, `files.stat` / `files.read`),
 * so what runs is the real Cerea path: the SSE bridge, the timeline fold, the
 * transcript, the card, the panel. The Go side (the tool, its confinement and
 * limits, the lift onto the part) is tested in `agent/`.
 *
 * With SHOW_USER_SHOTS=<dir> the spec also writes screenshots of the card and
 * the open panel, desktop and phone, light and dark (the owner's review).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, E2E_APP_URL, MOCK_OIDC_ISSUER } from "./fixtures";
import { seedUser } from "./machineHarness";
import { FakeMachine } from "./fake-machine";
import {
	OpError,
	type Backend,
	type Part,
	type Transcript,
} from "../src/lib/types/machineProtocol";

const SHOTS = process.env.SHOW_USER_SHOTS;

const PAGE_PATH = "out/report.html";
const REPORT = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#f8fafc;color:#0f172a}
h1{margin:0 0 4px}.sub{color:#475569;margin:0 0 20px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px}
.n{font-size:28px;font-weight:700}.bar{height:8px;border-radius:4px;background:#3b82f6;margin-top:10px}
</style></head><body>
<h1>Quarterly report</h1><p class="sub">Revenue by region, Q3</p>
<div class="grid">
<div class="card"><div class="n">1.9M</div>North<div class="bar" style="width:90%"></div></div>
<div class="card"><div class="n">1.2M</div>South<div class="bar" style="width:60%"></div></div>
<div class="card"><div class="n">0.8M</div>East<div class="bar" style="width:40%"></div></div>
</div></body></html>`;
const CHANGED_PAGE = REPORT.replace("Quarterly report", "Annual report");

const presented = (over: Record<string, unknown> = {}) => ({
	path: PAGE_PATH,
	kind: "html",
	title: "Quarterly report",
	note: "Revenue by region, from the data in data.csv.",
	mime: "text/html; charset=utf-8",
	size: REPORT.length,
	revision: "rev-1",
	...over,
});

const showPart = (messageId: string): Part =>
	({
		id: `${messageId}_show`,
		messageId,
		role: "assistant",
		type: "tool",
		callId: "call_show",
		tool: "show_user",
		status: "completed",
		title: "show_user",
		input: { path: PAGE_PATH, title: "Quarterly report" },
		output: JSON.stringify({ shown: true, ...presented(), message: "Shown to the person." }),
		presented: presented(),
	}) as Part;

function transcript(): Transcript {
	return {
		messages: [
			{
				message: {
					id: "msg_u1",
					role: "user",
					createdAt: new Date(1000).toISOString(),
					clientMessageId: "c_1",
				},
				parts: [
					{
						id: "part_u1",
						messageId: "msg_u1",
						role: "user",
						type: "text",
						text: "Build me a one-page report of revenue by region.",
					},
				],
			},
			{
				message: { id: "msg_a1", role: "assistant", createdAt: new Date(2000).toISOString() },
				parts: [
					{
						id: "part_a1",
						messageId: "msg_a1",
						role: "assistant",
						type: "text",
						text: "I built the report as one self-contained page.",
					},
					showPart("msg_a1"),
					{
						id: "part_a2",
						messageId: "msg_a1",
						role: "assistant",
						type: "text",
						text: "Open the card above to look at it.",
					},
				],
			},
		],
		permissions: [],
		status: "idle",
		usage: null,
		todos: [],
	};
}

function backend(showUser: boolean): Backend {
	return {
		id: "opencode",
		version: "1.18.32",
		capabilities: {
			diff: true,
			children: true,
			usage: true,
			compact: true,
			images: true,
			files: true,
			worktrees: false,
			questions: true,
			toolImages: true,
			agentTools: true,
			...(showUser ? { showUser: true } : {}),
		},
	};
}

async function connectFakeMachine(sub: string, name: string, showUser: boolean) {
	const res = await fetch(`${MOCK_OIDC_ISSUER}/__control/mint`, {
		method: "POST",
		body: JSON.stringify({ sub }),
	});
	const { access_token: token } = (await res.json()) as { access_token: string };
	const fake = new FakeMachine(
		`${E2E_APP_URL.replace(/^http/, "ws")}/api/v2/code/machine`,
		{
			authorization: `Bearer ${token}`,
			"x-pystino-machine-id": randomUUID(),
			"x-pystino-machine-name": name,
		},
		{
			backends: [backend(showUser)],
			machine: { capabilities: { files: true, fileDownload: true } },
			policy: { workspaceRoots: [], allowFreeModels: false },
		}
	);
	await fake.hello();
	return fake;
}

async function pairAndStartSession(page: Page, name: string) {
	await page.goto(`${E2E_APP_BASE}/code`);
	await page.getByRole("button", { name: "Agents", exact: true }).click();
	await expect(page.getByText(name)).toBeVisible({ timeout: 15_000 });
	await page.getByRole("button", { name: "Confirm this computer" }).click();
	await page.getByRole("button", { name: "Add a workspace to this computer" }).click();
	await page.getByLabel("Directory on the computer").fill("/repo");
	await page.getByLabel("Title (optional)").fill("repo");
	await page.getByRole("dialog").getByRole("button", { name: "Add workspace" }).click();
	await expect(page.getByRole("link", { name: /^repo/ })).toBeVisible();
	await page.getByRole("button", { name: "Start a session in this workspace" }).click();
	await page.getByRole("button", { name: "Ask", exact: true }).click();
	await page.getByRole("button", { name: "Start session" }).click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
}

/** The computer's files, as the tool's page would sit on its disk. */
function serveFiles(machine: FakeMachine, disk: { text: string; revision: string } | null) {
	machine.onOp("files.stat", (args: { path: string }) => {
		if (!disk || args.path !== PAGE_PATH) {
			throw new OpError("not_found", "no such path");
		}
		return {
			entry: {
				name: "report.html",
				path: PAGE_PATH,
				type: "file",
				size: disk.text.length,
				mtime: new Date(0).toISOString(),
				revision: disk.revision,
				hidden: false,
				ignored: false,
				redacted: false,
			},
		};
	});
	machine.onOp("files.read", (args: { path: string }) => {
		if (!disk || args.path !== PAGE_PATH) {
			throw new OpError("not_found", "no such path");
		}
		return {
			path: PAGE_PATH,
			revision: disk.revision,
			size: disk.text.length,
			offset: 0,
			length: disk.text.length,
			eof: true,
			kind: "text",
			mime: "text/html",
			encoding: "utf-8",
			content: disk.text,
		};
	});
}

test.describe("an agent shows the user a page", () => {
	let fake: FakeMachine | null = null;

	test.afterEach(async ({ page }) => {
		fake?.close();
		fake = null;
		await page.close().catch(() => {});
	});

	async function open(
		page: Page,
		db: Parameters<typeof seedUser>[0],
		sessionCookie: string,
		showUser = true
	) {
		const sub = `e2e-${randomUUID()}`;
		await seedUser(db, sessionCookie, sub);
		const name = `show-${randomUUID().slice(0, 6)}`;
		fake = await connectFakeMachine(sub, name, showUser);
		await pairAndStartSession(page, name);
		const machine = fake;
		const created = machine.model.sessions.at(-1);
		if (!created) throw new Error("the pair flow created no session");
		return { machine, sessionId: created.id, deviceId: machine.deviceId };
	}

	const shot = async (page: Page, file: string) => {
		if (!SHOTS) return;
		mkdirSync(SHOTS, { recursive: true });
		await page.screenshot({ path: `${SHOTS}/${file}.png` });
	};

	test("the card appears live, opens the panel in the sandbox, and survives a reload", async ({
		page,
		db,
		session,
	}) => {
		const { machine, sessionId, deviceId } = await open(page, db, session.sessionId);
		serveFiles(machine, { text: REPORT, revision: "rev-1" });
		machine.model.transcripts.set(sessionId, transcript());
		await page.goto(`${E2E_APP_BASE}/code?device=${deviceId}&agent=${sessionId}`);

		// The agent's own words around the card, and the card is the chat's.
		await expect(page.getByText("I built the report as one self-contained page.")).toBeVisible();
		const card = page.getByRole("button", { name: "Open file: Quarterly report" });
		await expect(card).toBeVisible();
		await expect(card).toContainText("Web app");
		await expect(page.getByTestId("agent-presented-note")).toContainText("Revenue by region");
		await expect(page.getByText("Open the card above to look at it.")).toBeVisible();
		await shot(page, "01-card-in-transcript");

		await card.click();
		const frame = page.locator("iframe[sandbox]");
		await expect(frame).toBeVisible();
		const sandbox = (await frame.getAttribute("sandbox")) ?? "";
		expect(sandbox).not.toContain("allow-same-origin");
		expect(sandbox).not.toContain("allow-top-navigation");
		await expect(page.frameLocator("aside iframe[sandbox]").getByRole("heading")).toHaveText(
			"Quarterly report"
		);
		await shot(page, "02-panel-open");

		// A reload: the transcript is the computer's, so the card is derived again.
		await page.reload();
		await expect(page.getByRole("button", { name: "Open file: Quarterly report" })).toBeVisible();
	});

	test("a page shown live by a running turn gets its card", async ({ page, db, session }) => {
		const { machine, sessionId, deviceId } = await open(page, db, session.sessionId);
		serveFiles(machine, { text: REPORT, revision: "rev-1" });
		await page.goto(`${E2E_APP_BASE}/code?device=${deviceId}&agent=${sessionId}`);
		await expect(page.getByText("Quarterly report")).toHaveCount(0);
		// The bridge subscribes right after the snapshot read: push once it has.
		await expect
			.poll(() => machine.opLog.filter((o) => o.op === "session.sync").length)
			.toBeGreaterThan(0);
		await expect(page.getByText("Ready when you are")).toBeVisible();

		// What the machine has done is also in the snapshot a (re)connecting stream
		// reads, as on a real galopin: Cerea may take the part from either, and the
		// test does not depend on which subscription was up first.
		const turn = transcript();
		machine.model.transcripts.set(sessionId, {
			...turn,
			messages: [{ message: turn.messages[1].message, parts: [showPart("msg_a1")] }],
		});
		machine.pushEvent(sessionId, {
			kind: "message",
			message: { id: "msg_a9", role: "assistant", createdAt: new Date().toISOString() },
		});
		machine.pushEvent(sessionId, {
			kind: "part",
			part: { ...showPart("msg_a9"), id: "msg_a9_show", callId: "call_live" } as Part,
		});
		await expect(page.getByRole("button", { name: "Open file: Quarterly report" })).toBeVisible();
	});

	test("says when the file changed after it was shown, and shows the current one", async ({
		page,
		db,
		session,
	}) => {
		const { machine, sessionId, deviceId } = await open(page, db, session.sessionId);
		serveFiles(machine, { text: CHANGED_PAGE, revision: "rev-2" });
		machine.model.transcripts.set(sessionId, transcript());
		await page.goto(`${E2E_APP_BASE}/code?device=${deviceId}&agent=${sessionId}`);
		const card = page.getByRole("button", { name: "Open file: Quarterly report" });
		await expect(card).toContainText("changed since shown");
		await card.click();
		await expect(page.getByTestId("presented-changed")).toBeVisible();
		await expect(page.frameLocator("aside iframe[sandbox]").getByRole("heading")).toHaveText(
			"Annual report"
		);
	});

	test("says when the file is gone", async ({ page, db, session }) => {
		const { machine, sessionId, deviceId } = await open(page, db, session.sessionId);
		serveFiles(machine, null);
		machine.model.transcripts.set(sessionId, transcript());
		await page.goto(`${E2E_APP_BASE}/code?device=${deviceId}&agent=${sessionId}`);
		const card = page.getByRole("button", { name: "Open file: Quarterly report" });
		await expect(card).toContainText("No longer on the computer");
		await expect(card).toBeDisabled();
	});

	test("a galopin without the capability shows no card and breaks nothing", async ({
		page,
		db,
		session,
	}) => {
		const { machine, sessionId, deviceId } = await open(page, db, session.sessionId, false);
		serveFiles(machine, { text: REPORT, revision: "rev-1" });
		machine.model.transcripts.set(sessionId, transcript());
		await page.goto(`${E2E_APP_BASE}/code?device=${deviceId}&agent=${sessionId}`);
		await expect(page.getByText("Open the card above to look at it.")).toBeVisible();
		await expect(page.getByTestId("agent-presented")).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Open file: Quarterly report" })).toHaveCount(0);
	});

	test("screenshots: phone, light and dark", async ({ page, db, session }) => {
		test.skip(!SHOTS, "set SHOW_USER_SHOTS to write the owner's screenshots");
		const { machine, sessionId, deviceId } = await open(page, db, session.sessionId);
		serveFiles(machine, { text: REPORT, revision: "rev-1" });
		machine.model.transcripts.set(sessionId, transcript());
		const url = `${E2E_APP_BASE}/code?device=${deviceId}&agent=${sessionId}`;
		for (const scheme of ["light", "dark"] as const) {
			await page.emulateMedia({ colorScheme: scheme });
			await page.setViewportSize({ width: 1280, height: 800 });
			await page.goto(url);
			await page.getByRole("button", { name: "Open file: Quarterly report" }).click();
			await expect(page.locator("iframe[sandbox]")).toBeVisible();
			await page.waitForTimeout(600);
			await shot(page, `desktop-${scheme}-panel`);
			await page.setViewportSize({ width: 390, height: 780 });
			await page.goto(url);
			await expect(page.getByRole("button", { name: "Open file: Quarterly report" })).toBeVisible();
			await page.waitForTimeout(300);
			await shot(page, `phone-${scheme}-card`);
			await page.getByRole("button", { name: "Open file: Quarterly report" }).click();
			await expect(page.locator("iframe[sandbox]")).toBeVisible();
			await page.waitForTimeout(600);
			await shot(page, `phone-${scheme}-panel`);
			await page.setViewportSize({ width: 1280, height: 800 });
			await page.goto(url);
			await expect(page.getByRole("button", { name: "Open file: Quarterly report" })).toBeVisible();
			await page.waitForTimeout(300);
			await shot(page, `desktop-${scheme}-card`);
		}
	});
});
