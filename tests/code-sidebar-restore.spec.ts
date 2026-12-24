import { routeComputers } from "./computersStub";
/**
 * The sidebar's Computers branch and its list, hermetically: the /code endpoints are stubbed at
 * the network layer, so the real client code path runs, the same pattern
 * code-kebab-layout.spec.ts and code-answer.spec.ts use.
 */
import { test, expect, E2E_APP_BASE, openComputers } from "./fixtures";
import { routeAgent, routeAgents, routeStream } from "./agentsStub";

const DEVICE = "srv_e2e_device";
const WS = "ws_e2e";
const AGENT = "agent_e2e";
const AGENT_TITLE = "e2e-restore-agent";

test.beforeEach(async ({ page }) => {
	await routeComputers(page, () => [
		{ id: DEVICE, name: "e2e box", status: "paired", online: true },
	]);
	await routeAgent(page, AGENT, () => ({
		agent: {
			id: AGENT,
			title: AGENT_TITLE,
			provider: "opencode",
			state: "idle",
			cwd: "/repo",
			workspaceId: WS,
		},
	}));
	await page.route("**/api/v3/workspaces?*", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ items: [{ id: WS, name: "repo", path: "/repo" }], nextCursor: null }),
		})
	);
	await routeAgents(page, () => ({
		agents: [
			{
				id: AGENT,
				title: AGENT_TITLE,
				provider: "opencode",
				state: "idle",
				cwd: "/repo",
				workspaceId: WS,
			},
		],
	}));

	// An idle-turn snapshot: the agent screen mounts without needing a live
	// stream for this spec, which only cares about the sidebar.
	const stream = [{ type: "turnState", state: "done", serverNow: Date.now() }];
	await routeStream(page, AGENT, () => stream);
});

test("@smoke Computers starts closed, even on an agent's own address, and stays open after a reload", async ({
	page,
}) => {
	await page.goto(`${E2E_APP_BASE}/code?device=${DEVICE}&ws=${WS}&agent=${AGENT}`);

	// Navigation never opens it: the session is listed below instead.
	const chevron = page.getByRole("button", { name: /^(Expand|Collapse) Computers$/ });
	await expect(chevron).toHaveAttribute("aria-expanded", "false");
	await expect(page.getByTestId("computers-online")).toHaveText("1 online");
	await expect(page.getByTestId("device-rail")).toHaveCount(0);

	await openComputers(page);
	await expect(page.getByTestId("device-rail")).toBeVisible();
	await expect(page.getByRole("button", { name: "Pair", exact: true })).toBeVisible();

	await page.reload();
	await expect(chevron).toHaveAttribute("aria-expanded", "true");
	await expect(page.getByTestId("device-rail")).toBeVisible();
});

test("a session no chat started has its own row beside the chats", async ({
	page,
	seedConversation,
}) => {
	await seedConversation({ title: "an ordinary chat row" });

	await page.goto(`${E2E_APP_BASE}/`);

	await expect(page.getByText("an ordinary chat row")).toBeVisible();
	const row = page.getByTestId("session-list-row");
	await expect(row).toContainText(AGENT_TITLE);
	await expect(row.getByTestId("session-computer")).toHaveText("e2e box");
	await row.click();
	await page.waitForURL(`**${E2E_APP_BASE}/code?device=${DEVICE}&ws=${WS}&agent=${AGENT}`);
});
