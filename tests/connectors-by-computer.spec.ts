/**
 * Resources > Connectors: connectors that run on the user's computers are listed once, under their
 * computer, and Remove computer is in that computer's section. Real app, fake computers.
 */
import { randomUUID } from "node:crypto";
import { test, expect, E2E_APP_BASE, MOCK_OIDC_ISSUER, E2E_APP_URL } from "./fixtures";
import { seedUser } from "./machineHarness";
import { FakeMachine, emptyModel, type FakeMcpServer } from "./fake-machine";

async function connect(name: string, mode: "connectors" | undefined, servers: FakeMcpServer[]) {
	const res = await fetch(`${MOCK_OIDC_ISSUER}/__control/mint`, {
		method: "POST",
		body: JSON.stringify({ sub: "ada-sub" }),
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
			machine: { ...(mode ? { mode } : {}), capabilities: { mcp: true, files: true } } as never,
			mcp: { servers },
			policy: { workspaceRoots: [], allowFreeModels: false },
			hostname: name,
		},
		emptyModel()
	);
	return { fake, hello: await fake.hello() };
}

test("each computer is a section with its connectors and its Remove button", async ({
	page,
	db,
	session,
}) => {
	test.setTimeout(120_000);
	await seedUser(db, session.sessionId, "ada-sub");
	const studio = await connect("Studio laptop", "connectors", [
		{ name: "notes", description: "My notes folder" },
		{ name: "crm", transport: "http", state: "needs-login" },
	]);
	const dev = await connect("Dev box", undefined, [{ name: "build-tools" }]);
	try {
		await page.goto(`${E2E_APP_BASE}/resources?tab=mcp`);
		const json = { "content-type": "application/json" };
		// A connectors-only computer pairs itself at its first hello; the agent computer waits.
		expect(studio.hello.status).toBe("paired");
		expect(dev.hello.status).toBe("pending");
		const pair = await page.request.patch(
			`${E2E_APP_BASE}/api/v2/code/devices?id=${dev.hello.deviceId}`,
			{ data: { action: "confirm" }, headers: json }
		);
		expect(pair.ok()).toBe(true);
		await page.reload();
		const laptop = page.getByRole("region", { name: "Studio laptop" });
		await expect(laptop).toBeVisible({ timeout: 30_000 });
		await expect(laptop.getByText("Connectors only")).toBeVisible();
		await expect(laptop.getByText("Connected", { exact: true })).toBeVisible();
		await expect(laptop.getByTestId("local-connector")).toHaveCount(2);
		await expect(laptop.getByRole("button", { name: "Sign in" })).toBeVisible();
		await expect(laptop.getByRole("button", { name: "Remove computer" })).toBeVisible();

		const box = page.getByRole("region", { name: "Dev box" });
		await expect(box.getByText("Coding agents and connectors")).toBeVisible();
		await expect(box.getByTestId("local-connector")).toHaveCount(1);
		// An agent computer can be removed here too, and its link opens the Agents panel.
		await expect(box.getByRole("button", { name: "Remove computer" })).toBeVisible();
		await expect(box.getByRole("link", { name: "Manage under Computers" })).toHaveAttribute(
			"href",
			/\/code$/
		);

		// Each connector appears once on the page, and there is no second list of them.
		await expect(page.getByTestId("local-connector")).toHaveCount(3);
		await expect(page.getByTestId("local-section")).toHaveCount(0);

		page.once("dialog", (dialog) => void dialog.accept());
		await laptop.getByRole("button", { name: "Remove computer" }).click();
		await expect(page.getByRole("region", { name: "Studio laptop" })).toHaveCount(0);
		await expect(page.getByTestId("local-connector")).toHaveCount(1);

		// Agents off keeps the computer and its connectors here, and it can be switched back.
		const off = await page.request.patch(
			`${E2E_APP_BASE}/api/v2/code/devices?id=${dev.hello.deviceId}`,
			{ data: { action: "agent-use", value: false }, headers: json }
		);
		expect(off.ok()).toBe(true);
		await expect(box.getByText("Connectors only")).toBeVisible({ timeout: 20_000 });
		await expect(box.getByTestId("local-connector")).toHaveCount(1);
		await box.getByRole("button", { name: "Use for agents" }).click();
		await expect(box.getByText("Coding agents and connectors")).toBeVisible();

		let question = "";
		page.once("dialog", (dialog) => {
			question = dialog.message();
			void dialog.accept();
		});
		await box.getByRole("button", { name: "Remove computer" }).click();
		await expect(page.getByRole("region", { name: "Dev box" })).toHaveCount(0);
		expect(question).toContain("ends coding agents");
		// Gone for good, from both lists, not only from this page's own copy.
		await page.reload();
		await expect(page.getByTestId("local-connectors")).toBeVisible();
		await expect(page.getByRole("region", { name: "Dev box" })).toHaveCount(0);
		const listed = await page.request.get(`${E2E_APP_BASE}/api/v2/code/devices`);
		expect(await listed.text()).not.toContain("Dev box");
	} finally {
		studio.fake.close();
		dev.fake.close();
	}
});
