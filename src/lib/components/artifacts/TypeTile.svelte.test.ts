/**
 * The tile's label fits its tile: every word the side pane puts there, in every
 * language users can pick, measured in the app's own font. One that does not fit
 * is cut inside the tile instead of spilling over the text next to it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import "../../../styles/main.css";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { m } from "#lib/paraglide/messages.js";
import LucideBot from "~icons/lucide/bot";
import TypeTile from "./TypeTile.svelte";

const LABELS = {
	helper: m["chat.helpers.tag"],
	task: m["chat.background.tag_task"],
	schedule: m["chat.background.tag_schedule"],
	agent: m["chat.deliverables.agent_tag"],
};

async function measure(tag: string) {
	const screen = await renderWithApp(TypeTile, { icon: LucideBot, tag });
	const tile = screen.getByTestId("artifact-type-icon").element().getBoundingClientRect();
	const label = screen.getByTestId("artifact-type-tag").element() as HTMLElement;
	return { tile, box: label.getBoundingClientRect(), label };
}

describe("TypeTile label", () => {
	beforeAll(async () => {
		await document.fonts.load('600 10px "Inter"');
		expect(document.fonts.check('600 10px "Inter"')).toBe(true);
	});

	for (const locale of ["en", "it"] as const) {
		for (const [name, message] of Object.entries(LABELS)) {
			it(`shows the whole ${name} label in ${locale}`, async () => {
				const { label, tile } = await measure(message({}, { locale }));
				expect(tile.width).toBe(44);
				expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth || label.offsetWidth);
				// A little air on both sides, not letters touching the edges.
				expect(label.scrollWidth).toBeLessThanOrEqual(42);
			});
		}
	}

	it("keeps a label that is too long inside the tile", async () => {
		const { box, tile, label } = await measure("PIANIFICAZIONE");
		expect(label.scrollWidth).toBeGreaterThan(44);
		expect(box.left).toBeGreaterThanOrEqual(tile.left);
		expect(box.right).toBeLessThanOrEqual(tile.right);
	});
});
