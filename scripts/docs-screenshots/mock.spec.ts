import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { ObjectId } from "mongodb";
import type { Page } from "playwright/test";
import {
	test,
	expect,
	stubCodeStatus,
	waitForHydration,
	E2E_APP_URL,
} from "../../tests/fixtures.ts";
import { seedUser } from "../../tests/machineHarness.ts";
import { emptyModel } from "../../tests/fake-machine.ts";
import { connectFake, sessionRow, phonePage } from "./common.ts";

const OUT = "/tmp/shots";
mkdirSync(OUT, { recursive: true });
const HOUR = 3600e3;

// Text sizes tried on the desktop sidebar: the tokens and the row heights, nothing else.
const SIZES: Record<string, string> = {
	"15": "",
	"14": `nav.app-sidebar{--text-xs:.75rem;--text-sm:.875rem;--text-smd:.875rem;--text-base:.9375rem}
		nav.app-sidebar .h-9{height:2rem}`,
	"13": `nav.app-sidebar{--text-xs:.6875rem;--text-sm:.8125rem;--text-smd:.8125rem;--text-base:.875rem}
		nav.app-sidebar .h-9{height:1.75rem}`,
};

test("pictures", async ({ page, db, session, browser }) => {
	test.setTimeout(240_000);
	const userId = await seedUser(db, session.sessionId, "ada-sub");
	await db
		.collection("users")
		.updateOne({ _id: userId }, { $set: { name: "Ada Lovelace", username: "ada.lovelace" } });

	const projects: Record<string, ObjectId> = {};
	for (const [i, name] of [
		"Energy forecast",
		"Horizon proposal",
		"Group website",
		"Infrastructure",
	].entries()) {
		projects[name] = new ObjectId();
		const at = new Date(Date.now() - (4 - i) * HOUR);
		await db.collection("projects").insertOne({
			_id: projects[name],
			userId,
			name,
			instructions: "",
			knowledgeBaseIds: [],
			indexPastChats: false,
			retrievalLimit: 6,
			shares: [],
			createdAt: at,
			updatedAt: at,
		} as never);
	}
	const chats: [string, number, string?][] = [
		["Move the backups to the new server", 0.1, "Infrastructure"],
		["Budget table for work package 3", 0.7, "Horizon proposal"],
		["Compare two GPU quotes", 1.5],
		["Reply to the reviewers", 3, "Horizon proposal"],
		["Certificate renewal checklist", 30, "Infrastructure"],
		["Slides for the group meeting", 34],
		["Partner roles and effort", 52, "Horizon proposal"],
		["Explain surface codes to students", 75],
		["Landing page wording", 100, "Group website"],
		["Holiday request email", 125],
		["Network plan for the lab", 220, "Infrastructure"],
		["Load data cleaning", 300, "Energy forecast"],
		["Summary of the cluster survey", 330],
		["Python script to rename photos", 400],
	];
	const ids: Record<string, ObjectId> = {};
	for (const [title, ago, project] of chats) {
		const at = new Date(Date.now() - ago * HOUR);
		const m = [randomUUID(), randomUUID(), randomUUID()];
		const msg = (i: number, from: string, content: string) => ({
			id: m[i],
			from,
			content,
			ancestors: m.slice(0, i),
			children: m.slice(i + 1, i + 2),
			createdAt: at,
			updatedAt: at,
		});
		ids[title] = new ObjectId();
		await db.collection("conversations").insertOne({
			_id: ids[title],
			userId,
			model: "test-org/test-model",
			title,
			rootMessageId: m[0],
			messages: [msg(0, "system", ""), msg(1, "user", title), msg(2, "assistant", "Sure.")],
			createdAt: at,
			updatedAt: at,
			...(project ? { projectId: projects[project] } : {}),
		} as never);
	}

	const ws = (id: string, name: string, branch: string) => ({
		id,
		name,
		path: `/home/ada/${name}`,
		createdAt: new Date(0).toISOString(),
		isGitRepo: true,
		branch,
	});
	const model = (
		spaces: ReturnType<typeof ws>[],
		rows: [string, string, string, number, ("ask" | "busy")?][]
	) => {
		const out = emptyModel();
		out.workspaces = spaces as never;
		out.sessions = rows.map(([id, w, title, min, state]) => {
			const row = sessionRow(id, w, title, min, state === "ask" ? 1 : 0);
			if (state === "busy") row.status = "busy";
			return row;
		});
		return out;
	};
	const station = await connectFake(
		"ada-workstation",
		"ada-sub",
		model(
			[ws("w-fc", "load-forecast", "main"), ws("w-site", "group-website", "new-landing")],
			[
				["s-fix", "w-fc", "Fix the holiday outliers", 12, "ask"],
				["s-test", "w-fc", "Add tests for the loader", 190],
				["s-dep", "w-fc", "Update the dependencies", 1700],
				["s-doc", "w-fc", "Document the data format", 4000],
				["s-land", "w-site", "Build the new landing page", 60 * 26],
				["s-img", "w-site", "Compress the pictures", 60 * 80],
			]
		)
	);
	const request = {
		id: "perm-1",
		sessionId: "s-fix",
		tool: "edit",
		title: "Change clean.py",
		patterns: ["clean.py"],
		metadata: { filepath: "clean.py" },
		callId: "c1",
		always: ["clean.py"],
		class: "edit",
	};
	station.onOp("permissions.pending", () => ({
		permissions: [
			{
				sessionId: "s-fix",
				workspaceId: "w-fc",
				sessionTitle: "Fix the holiday outliers",
				request,
			},
		],
		questions: [],
	}));
	await connectFake(
		"lab-server",
		"ada-sub",
		model(
			[ws("w-ops", "server-config", "main")],
			[
				["s-bak", "w-ops", "Copy the backups and check them", 2, "busy"],
				["s-cert", "w-ops", "Renew the certificates", 60 * 31],
			]
		)
	);
	const laptop = await connectFake("ada-laptop", "ada-sub", model([], []));

	await stubCodeStatus(page);
	const owned = { name: { $in: ["ada-workstation", "lab-server", "ada-laptop"] } };
	await expect.poll(() => db.collection("codeDevices").countDocuments(owned)).toBe(3);
	const devices = await db.collection("codeDevices").find(owned).toArray();
	for (const d of devices) {
		const res = await page.request.patch(`${E2E_APP_URL}/api/v2/code/devices?id=${d._id}`, {
			data: { action: "confirm" },
		});
		expect(res.ok()).toBe(true);
	}
	(laptop as unknown as { close(): void }).close();
	await page.waitForTimeout(500);
	await db
		.collection("codeDevices")
		.updateOne({ name: "ada-laptop" }, { $set: { lastSeenAt: new Date(Date.now() - 50 * HOUR) } });
	const lab = devices.find((d) => d.name === "lab-server");
	const title = "Move the backups to the new server";
	await db.collection("agentSessionChats").insertOne({
		_id: new ObjectId(),
		userId,
		deviceId: String(lab?._id),
		sessionId: "s-bak",
		conversationId: ids[title],
		title: "Copy the backups and check them",
		machine: "lab-server",
		workspaceId: "w-ops",
		workspace: "server-config",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);

	const shoot = async (
		p: Page,
		name: string,
		o: {
			mode: string;
			path?: string;
			size?: string;
			open?: string[];
			dark?: boolean;
			sidebar?: boolean;
		}
	) => {
		await p.evaluate(
			([mode]) => {
				localStorage.setItem("mock", mode);
				localStorage.removeItem("nav.computers.open");
			},
			[o.mode]
		);
		await p.emulateMedia({ reducedMotion: "reduce" });
		await p.goto(`${E2E_APP_URL}${o.path ?? "/"}`);
		await waitForHydration(p);
		if (o.size && SIZES[o.size]) await p.addStyleTag({ content: SIZES[o.size] });
		const nav = p.locator("nav.app-sidebar").filter({ visible: true });
		await expect(nav.getByTestId("session-mark").first()).toBeVisible({ timeout: 30_000 });
		for (const label of o.open ?? []) {
			const b = nav.getByRole("button", { name: `Expand ${label}`, exact: true });
			if (await b.count()) await b.first().click();
		}
		await p.waitForTimeout(700);
		await (o.sidebar ? nav : p).screenshot({ path: `${OUT}/${name}.png` });
	};
	const desk = await browser.newContext({
		storageState: await page.context().storageState(),
		viewport: { width: 1360, height: 900 },
		deviceScaleFactor: 2,
	});
	const d = await desk.newPage();
	await stubCodeStatus(d);
	await d.goto(E2E_APP_URL);
	await shoot(d, "now", { mode: "", sidebar: true });
	for (const size of ["15", "14", "13"])
		await shoot(d, `b-${size}`, { mode: "b", size, sidebar: true });
	await shoot(d, "a-14", { mode: "a", size: "14", sidebar: true });
	await shoot(d, "b-14-open", {
		mode: "b",
		size: "14",
		sidebar: true,
		open: ["Projects", "Horizon proposal", "Computers"],
	});
	await d.evaluate(() => {
		localStorage.clear();
		sessionStorage.clear();
		localStorage.setItem("mock", "b");
	});
	await d.goto(`${E2E_APP_URL}/code`, { waitUntil: "commit" });
	await expect(d.getByTestId("mock-computers")).toBeVisible({ timeout: 20_000 });
	await d.addStyleTag({ content: SIZES["14"] });
	await d.waitForTimeout(1500);
	await d.screenshot({ path: `${OUT}/computers.png` });

	const mark = (x: string) => console.log("STEP", x);
	mark("phone");
	const phone = await phonePage(browser, page);
	await phone.goto(E2E_APP_URL);
	await phone.evaluate(() => localStorage.setItem("mock", "b"));
	await phone.goto(E2E_APP_URL);
	await waitForHydration(phone);
	await phone.getByRole("button", { name: "Open menu" }).first().tap({ timeout: 10_000 });
	await phone.waitForTimeout(2500);
	await phone.screenshot({ path: `${OUT}/phone.png` });
	await phone.goto(`${E2E_APP_URL}/code`, { waitUntil: "commit" });
	await phone.waitForTimeout(3000);
	await phone.screenshot({ path: `${OUT}/phone-computers.png` });
});
