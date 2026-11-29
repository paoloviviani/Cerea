import { describe, expect, it } from "vitest";
import { cookieActions, panelReport } from "../src/main/testHookQueries.ts";

describe("the smoke's panel report", () => {
	it("keeps the geometry and focus it was given", () => {
		const rect = { x: 1, y: 2, width: 3, height: 4 };
		expect(
			panelReport({
				open: true,
				pane: "browser",
				width: 500,
				content: { width: 1360, height: 860 },
				cereaVisible: true,
				cerea: rect,
				panelRect: { ...rect, x: 900 },
				views: [{ id: "p1", visible: true, bounds: rect }],
				cereaFocused: false,
				focusedPages: ["p1"],
				working: true,
				menu: { label: "Show browser", accelerator: "CommandOrControl+B" },
			})
		).toEqual({
			open: true,
			pane: "browser",
			width: 500,
			content: { width: 1360, height: 860 },
			cereaVisible: true,
			cerea: rect,
			panelRect: { ...rect, x: 900 },
			views: [{ id: "p1", visible: true, bounds: rect }],
			focus: { cerea: false, pages: ["p1"] },
			working: true,
			menu: { label: "Show browser", accelerator: "CommandOrControl+B" },
		});
	});
});

describe("the smoke's cookie command", () => {
	it("sets the named cookie in both sessions and lists nothing itself", () => {
		expect(cookieActions("smoke", "https://chat.example.org/chat")).toEqual([
			{ partition: "cerea", name: "smoke", value: "1", url: "https://chat.example.org/chat/" },
			{
				partition: "panel",
				name: "smoke-panel",
				value: "1",
				url: "https://chat.example.org/chat/",
			},
		]);
	});

	it("only lists for `-`", () => {
		expect(cookieActions("-", "https://chat.example.org/chat")).toEqual([]);
	});
});
