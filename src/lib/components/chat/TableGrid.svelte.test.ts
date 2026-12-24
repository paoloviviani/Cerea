import { afterEach, describe, it, expect, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import TableGrid from "./TableGrid.svelte";

const wide = (cols: number) =>
	`${Array.from({ length: cols }, (_, i) => `Column ${i + 1}`).join(",")}\n` +
	`${Array.from({ length: cols }, (_, i) => `A fairly long value for cell ${i + 1}`).join(",")}\n`;

describe("TableGrid on a narrow panel", () => {
	it("scrolls sideways, fades the right edge, and pins the first column", async () => {
		await page.viewport(390, 700);
		const screen = await render(TableGrid, { content: wide(8) });
		await expect.element(screen.getByTestId("table-fade-right")).toBeInTheDocument();
		expect(screen.container.querySelector('[data-testid="table-fade-left"]')).toBeNull();
		const first = screen.container.querySelector("tbody td");
		expect(first?.className).toContain("sticky");

		const scroller = screen.container.querySelector(".overflow-auto") as HTMLElement;
		scroller.scrollLeft = 200;
		scroller.dispatchEvent(new Event("scroll"));
		await expect.element(screen.getByTestId("table-fade-left")).toBeInTheDocument();
	});

	it("shows no fade when the table fits", async () => {
		await page.viewport(1200, 700);
		const screen = await render(TableGrid, { content: "A,B\n1,2\n" });
		expect(screen.container.querySelector('[data-testid="table-fade-right"]')).toBeNull();
	});

	it("keeps the wide table inside its panel: the scroller is the table's own and cells wrap", async () => {
		await page.viewport(390, 700);
		const screen = await render(TableGrid, { content: wide(8) });
		const grid = screen.container.querySelector('[data-testid="table-grid"]') as HTMLElement;
		const scroller = screen.container.querySelector(
			'[data-testid="table-scroller"]'
		) as HTMLElement;
		// The scroller never grows past the panel; the overflow is inside it.
		expect(scroller.getBoundingClientRect().right).toBeLessThanOrEqual(
			grid.getBoundingClientRect().right + 1
		);
		expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth);
		const cell = screen.container.querySelector("tbody td") as HTMLElement;
		expect(getComputedStyle(cell).textOverflow).not.toBe("ellipsis");
	});
});

describe("TableGrid hand editing", () => {
	const csv = "Name,Qty\nApples,3\nPears,5\n";

	it("offers Edit only when a save is wired and the table is not held", async () => {
		await page.viewport(1200, 700);
		const none = await render(TableGrid, { content: csv });
		expect(none.container.querySelector('[data-testid="table-edit"]')).toBeNull();
		none.unmount();
		const wired = await render(TableGrid, { content: csv, onsave: async () => {} });
		await expect.element(wired.getByTestId("table-edit")).toBeEnabled();
		wired.unmount();
		const busy = await render(TableGrid, {
			content: csv,
			onsave: async () => {},
			editDisabled: true,
		});
		await expect.element(busy.getByTestId("table-edit")).toBeDisabled();
	});

	it("edits a cell, adds and deletes a row, and saves the whole table once with one session id", async () => {
		await page.viewport(1200, 700);
		const saves: Array<[string, string]> = [];
		const screen = await render(TableGrid, {
			content: csv,
			onsave: async (c: string, s: string) => void saves.push([c, s]),
		});
		await screen.getByTestId("table-edit").click();
		const cells = screen.container.querySelectorAll<HTMLTextAreaElement>("tbody textarea");
		expect(cells).toHaveLength(4);
		await screen.getByLabelText("Cell in Qty").first().fill("4");
		await screen.getByTestId("table-add-row").click();
		const rows = screen.container.querySelectorAll("tbody tr");
		expect(rows).toHaveLength(3);
		await screen.getByTestId("table-delete-row").nth(1).click();
		await screen.getByTestId("table-edit-done").click();
		expect(saves).toHaveLength(1);
		expect(saves[0][0]).toBe("Name,Qty\nApples,4\n,\n");
		expect(saves[0][1]).toMatch(/^[0-9a-f-]{36}$/);
		await expect.element(screen.getByTestId("table-edit")).toBeInTheDocument();
	});

	it("saves nothing when nothing changed, and asks before discarding changes", async () => {
		await page.viewport(1200, 700);
		const saves: string[] = [];
		const screen = await render(TableGrid, {
			content: csv,
			onsave: async (c: string) => void saves.push(c),
		});
		await screen.getByTestId("table-edit").click();
		await screen.getByTestId("table-edit-done").click();
		expect(saves).toHaveLength(0);

		await screen.getByTestId("table-edit").click();
		await screen.getByLabelText("Cell in Name").first().fill("Quinces");
		await screen.getByTestId("table-edit-cancel").click();
		// the first press only asks
		await expect.element(screen.getByTestId("table-edit-done")).toBeInTheDocument();
		await screen.getByTestId("table-edit-cancel").click();
		await expect.element(screen.getByTestId("table-edit")).toBeInTheDocument();
		expect(saves).toHaveLength(0);
	});

	it("keeps the editor open with its changes when the save fails", async () => {
		await page.viewport(1200, 700);
		const screen = await render(TableGrid, {
			content: csv,
			onsave: async () => {
				throw new Error("down");
			},
		});
		await screen.getByTestId("table-edit").click();
		await screen.getByLabelText("Cell in Qty").first().fill("9");
		await screen.getByTestId("table-edit-done").click();
		await expect.element(screen.getByTestId("table-save-failed")).toBeInTheDocument();
		await expect.element(screen.getByTestId("table-edit-done")).toBeInTheDocument();
	});

	it("saves what was typed and goes read-only when the assistant takes the table", async () => {
		await page.viewport(1200, 700);
		const saves: string[] = [];
		const screen = await render(TableGrid, {
			content: csv,
			onsave: async (c: string) => void saves.push(c),
			locked: false,
		});
		await screen.getByTestId("table-edit").click();
		await screen.getByLabelText("Cell in Qty").first().fill("7");
		await screen.rerender({
			content: csv,
			onsave: async (c: string) => void saves.push(c),
			locked: true,
		});
		await expect.element(screen.getByTestId("table-locked-note")).toBeInTheDocument();
		expect(saves).toEqual(["Name,Qty\nApples,7\nPears,5\n"]);
		await expect.element(screen.getByTestId("table-edit")).toBeDisabled();
	});

	it("shows the lock note when the grid is built while the table is already locked", async () => {
		// The pane builds the grid again when the assistant's new version starts to stream in: the
		// lock is still on, and the note must not vanish with the old grid.
		const screen = await render(TableGrid, { content: csv, onsave: async () => {}, locked: true });
		await expect.element(screen.getByTestId("table-locked-note")).toBeInTheDocument();
	});
});

describe("TableGrid export to Excel", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => {
		vi.stubGlobal("fetch", realFetch);
		vi.restoreAllMocks();
	});

	function stub(tableXlsx: boolean) {
		const sent: { url: string; body: unknown }[] = [];
		vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
			if (String(url).endsWith("/api/v3/me")) return Response.json({ features: { tableXlsx } });
			if (String(url).endsWith("/api/v3/tables/xlsx")) {
				sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
				return new Response("workbook");
			}
			return realFetch(url, init);
		});
		return sent;
	}

	it("asks /me whether it can, and sends the table to the public API", async () => {
		await page.viewport(1200, 700);
		const sent = stub(true);
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
		const screen = await render(TableGrid, { content: "A,B\n1,2\n", title: "Stock" });
		await screen.getByTestId("table-export-excel").click();
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0].body).toEqual({ content: "A,B\n1,2\n", title: "Stock" });
	});

	it("offers no export where the server cannot make one", async () => {
		await page.viewport(1200, 700);
		stub(false);
		const screen = await render(TableGrid, { content: "A,B\n1,2\n" });
		await expect.element(screen.getByTestId("table-grid")).toBeInTheDocument();
		expect(screen.container.querySelector('[data-testid="table-export-excel"]')).toBeNull();
	});
});
