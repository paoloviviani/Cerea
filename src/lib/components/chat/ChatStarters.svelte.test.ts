import ChatStarters from "./ChatStarters.svelte";
import { renderWithApp } from "$lib/components/__tests__/renderWithApp";
import { describe, it, expect } from "vitest";

describe("ChatStarters", () => {
	it("offers four starters: three beginnings for the composer, one question to send", () => {
		const picked: Array<[string, boolean]> = [];
		const screen = renderWithApp(ChatStarters, {
			onstarter: (text: string, send: boolean) => picked.push([text, send]),
		});
		for (const id of ["draft", "analyse", "plan", "cerea"]) {
			(screen.getByTestId(`starter-${id}`).element() as HTMLButtonElement).click();
		}
		expect(picked.map(([, send]) => send)).toEqual([false, false, false, true]);
		expect(picked[2]?.[0]).toBe("Help me plan ");
		expect(picked[3]?.[0]).toContain("Cerea");
	});

	it("is as wide as the composer and wraps so every pill stays in view", () => {
		const screen = renderWithApp(ChatStarters, {});
		const row = screen.getByTestId("starters").element() as HTMLElement;
		expect(row.classList.contains("w-full")).toBe(true);
		expect(row.classList.contains("max-w-4xl")).toBe(true);
		expect(row.classList.contains("flex-wrap")).toBe(true);
		expect(row.classList.contains("overflow-x-auto")).toBe(false);
	});
});
