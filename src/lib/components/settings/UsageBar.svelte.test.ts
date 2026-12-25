import UsageBar from "./UsageBar.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { describe, expect, it } from "vitest";
import type { UsageEntry } from "#lib/types/UsageReport.ts";

describe("UsageBar", () => {
	it("renders a progress bar for an entry with a limit", async () => {
		const entry: UsageEntry = {
			label: "Monthly tokens",
			used: 250,
			limit: 1000,
			unit: "tokens",
			scope: "user",
		};
		const { container } = await renderWithApp(UsageBar, { entry });

		const bar = container.querySelector('[role="progressbar"]');
		expect(bar).not.toBeNull();
		expect(bar?.getAttribute("aria-valuenow")).toBe("250");
		expect(bar?.getAttribute("aria-valuemax")).toBe("1000");
		expect(container.textContent).toContain("Monthly tokens");
		expect(container.textContent).toContain("250");
		expect(container.textContent).toContain("1,000");
	});

	it("renders 'unknown' rather than a 0% bar when current_value was null", async () => {
		const entry: UsageEntry = {
			label: "Team requests",
			used: 0,
			limit: 500,
			unit: "requests",
			scope: "group",
			unknown: true,
		};
		const { container } = await renderWithApp(UsageBar, { entry });

		const bar = container.querySelector('[role="progressbar"]');
		expect(bar?.getAttribute("aria-valuenow")).toBeNull();
		expect(bar?.getAttribute("aria-valuetext")).toBe("unknown");
		expect(container.textContent).toContain("unknown");
		expect(container.textContent).not.toContain("0 /");
	});

	it("renders a shared budget as text only: the rule is named, no numbers and no bar", async () => {
		// An aggregate group rule or a global rule: the server sends the
		// existence of the limit, never its figures, so there is nothing to
		// key a bar off. Rendered as a statement, never "NaN".
		const entry: UsageEntry = {
			label: "Your group together",
			period: "per day",
			unit: "requests",
			scope: "group",
			noFigures: true,
		};
		const { container } = await renderWithApp(UsageBar, { entry });

		expect(container.querySelector('[role="progressbar"]')).toBeNull();
		expect(container.textContent).toContain("Your group together");
		expect(container.textContent).toContain("per day");
		expect(container.textContent).toContain("requests, figures not shown");
		expect(container.textContent).not.toContain("NaN");
		expect(container.textContent).not.toMatch(/0/);
	});

	it("renders a plain stat, no progress bar, when there is no limit", async () => {
		const entry: UsageEntry = {
			label: "You — spend",
			used: 3.5,
			unit: "USD",
			scope: "user",
			period: "per day",
		};
		const { container } = await renderWithApp(UsageBar, { entry });

		expect(container.querySelector('[role="progressbar"]')).toBeNull();
		expect(container.textContent).toContain("You — spend");
		expect(container.textContent).toContain("$3.50");
		expect(container.textContent).toContain("per day");
	});

	it("keeps a long label and its figures inside a narrow popup", async () => {
		const { container } = await renderWithApp(UsageBar, {
			compact: true,
			entry: {
				label: "Your group · a-rather-long-model-name-with-a-version",
				used: 14.03,
				limit: 20,
				unit: "EUR",
				period: "per month",
			},
		});
		container.style.width = "200px";

		expect(container.scrollWidth).toBeLessThanOrEqual(200);
		expect(container.textContent).toContain("€14.03 / €20.00");
	});
});
