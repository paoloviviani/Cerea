import "../../styles/main.css";
import Toast from "./Toast.svelte";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import { describe, expect, it } from "vitest";

describe("Toast", () => {
	it("keeps a notice with a long word inside a phone's screen", async () => {
		await page.viewport(360, 640);
		const path = `/home/ada/work/${"a-very-long-folder-name".repeat(4)}/report.html`;
		const screen = await render(Toast, { message: `Could not open ${path}` });
		const alert = screen.getByRole("alert").element();
		const box = alert.getBoundingClientRect();
		expect(box.left).toBeGreaterThanOrEqual(0);
		expect(box.right).toBeLessThanOrEqual(360);
		const text = alert.querySelector("h2") as HTMLElement;
		expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
		expect(text.scrollHeight).toBeLessThanOrEqual(text.clientHeight + 1);
	});
});
