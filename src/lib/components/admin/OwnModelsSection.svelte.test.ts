import OwnModelsSection from "./OwnModelsSection.svelte";
import { renderScreen, savedNote } from "#lib/components/__tests__/settingsScreen.ts";
import { unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("$env/dynamic/public", () => ({ env: { PUBLIC_APP_NAME: "chat-ui" } }));

const calls: { url: string; init?: RequestInit }[] = [];
function stub(v: { enabled: boolean; applies: boolean }) {
	calls.length = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			if (init?.method === "PUT") {
				return Response.json({ ...v, enabled: JSON.parse(String(init.body)).enabled });
			}
			return Response.json(v);
		})
	);
}
afterEach(async () => {
	await unmountRendered();
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("Administration -> Agents -> Allow models outside Pystino", () => {
	it("says what turning it on means, and saves { enabled } at once", async () => {
		stub({ enabled: false, applies: true });
		await renderScreen(OwnModelsSection);
		await expect.element(page.getByText("no quotas, privacy rules or costs")).toBeVisible();
		await page.getByTestId("own-models-enabled").click();
		await vi.waitFor(() => expect(calls.some((c) => c.init?.method === "PUT")).toBe(true));
		const put = calls.find((c) => c.init?.method === "PUT");
		expect(put?.url).toContain("/api/v2/admin/own-models");
		expect(JSON.parse(String(put?.init?.body))).toEqual({ enabled: true });
		await expect.element(savedNote()).toBeVisible();
	});

	it("is absent without a gateway", async () => {
		stub({ enabled: false, applies: false });
		await renderScreen(OwnModelsSection);
		await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
		await expect.element(page.getByTestId("own-models")).toBeInTheDocument();
		expect(document.querySelector('[data-testid="own-models-enabled"]')).toBeNull();
	});
});
