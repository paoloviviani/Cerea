import LocalAgentConnectors from "./LocalAgentConnectors.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("$env/dynamic/public", () => ({ env: { PUBLIC_APP_NAME: "chat-ui" } }));

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

const calls: { method: string; body?: string }[] = [];
function stub(over: Record<string, unknown> = {}) {
	calls.length = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			expect(url).toBe("/api/v3/agents/connectors");
			if (init?.method === "PATCH") {
				const body = JSON.parse(String(init.body));
				calls.push({ method: "PATCH", body: String(init.body) });
				return Response.json({
					selected: body.keys ?? ["connector:g"],
					appsToo: body.appsToo ?? true,
				});
			}
			return Response.json({
				options: [
					{ key: "connector:g", name: "GitHub", summary: "Issues and pull requests" },
					{ key: "connector:k", name: "Kiwi Flights", summary: "" },
				],
				computers: [
					{
						computerId: "d1",
						name: "Work laptop",
						options: [
							{
								key: "local:d1:calendar",
								name: "Infomaniak Calendar",
								detail: "calendar",
								kind: "local",
								summary: "",
							},
						],
					},
				],
				selected: ["connector:g"],
				appsToo: true,
				...over,
			});
		})
	);
}

describe("Resources -> Agents: the one list of connectors your agents may use", () => {
	it("shows each connector's title and own description, and a computer's servers under its name", async () => {
		stub();
		await renderWithApp(LocalAgentConnectors, {});
		await expect
			.element(page.getByRole("heading", { name: "Connectors your agents may use" }))
			.toBeVisible();
		await expect.element(page.getByText("Issues and pull requests")).toBeVisible();
		await expect.element(page.getByTestId("local-agent-connector:g")).toBeChecked();
		await expect.element(page.getByTestId("local-agent-connector:k")).not.toBeChecked();
		await expect
			.element(page.getByTestId("local-agents-computer-d1"))
			.toMatchTextContent("On Work laptop");
		await expect
			.element(page.getByTestId("local-agents-computer-d1"))
			.toMatchTextContent("Infomaniak Calendar");
		await expect.element(page.getByText("(calendar)")).toBeVisible();
		await expect.element(page.getByTestId("local-agent-local:d1:calendar")).not.toBeChecked();
	});

	it("draws no empty block when the only connectors are on computers", async () => {
		stub({ options: [], selected: [] });
		await renderWithApp(LocalAgentConnectors, {});
		await expect.element(page.getByTestId("local-agents-computer-d1")).toBeVisible();
		const section = page.getByTestId("local-agent-connectors").element();
		for (const list of section.querySelectorAll("ul")) {
			expect(list.children.length).toBeGreaterThan(0);
		}
	});

	it("saves a computer's server with the same list", async () => {
		stub();
		await renderWithApp(LocalAgentConnectors, {});
		await page.getByTestId("local-agent-local:d1:calendar").click();
		expect(JSON.parse(calls[0].body ?? "{}")).toEqual({
			keys: ["connector:g", "local:d1:calendar"],
		});
	});

	it("has the apps-on-my-computers switch on by default, and saves it alone", async () => {
		stub();
		await renderWithApp(LocalAgentConnectors, {});
		const toggle = page.getByTestId("local-agents-apps-too");
		await expect.element(toggle).toBeChecked();
		await expect
			.element(
				page.getByText(
					"Apps on my computers may use these connectors too (their own approvals apply)"
				)
			)
			.toBeVisible();
		await toggle.click();
		await expect.element(toggle).not.toBeChecked();
		expect(JSON.parse(calls[0].body ?? "{}")).toEqual({ appsToo: false });
	});

	it("shows the server's sentence for a list it refuses, rather than a status", async () => {
		stub();
		const answer = vi.mocked(fetch);
		const read = answer.getMockImplementation() as typeof fetch;
		answer.mockImplementation(async (url, init) =>
			init?.method === "PATCH"
				? Response.json(
						{ code: "invalid_request", detail: "You do not have that connector." },
						{ status: 400 }
					)
				: read(url, init)
		);
		await renderWithApp(LocalAgentConnectors, {});
		await page.getByTestId("local-agent-connector:k").click();
		await expect
			.element(page.getByRole("alert"))
			.toMatchTextContent("You do not have that connector.");
	});
});
