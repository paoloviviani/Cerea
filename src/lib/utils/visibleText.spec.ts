import { describe, expect, it } from "vitest";
import { visibleText } from "./visibleText";

describe("visibleText", () => {
	it("writes out characters that reorder text or draw nothing", () => {
		expect(visibleText("a\u202Eb\u200Bc\u2800d\u3164e\uFEFFf")).toBe(
			"a⟨U+202E⟩b⟨U+200B⟩c⟨U+2800⟩d⟨U+3164⟩e⟨U+FEFF⟩f"
		);
	});

	it("writes out controls, separators, private and unassigned code points", () => {
		expect(visibleText("\u0000\u001B\u007F\u0085\u2028\u2029\uE000\u{E0041}\u0378")).toBe(
			"⟨U+0000⟩⟨U+001B⟩⟨U+007F⟩⟨U+0085⟩⟨U+2028⟩⟨U+2029⟩⟨U+E000⟩⟨U+E0041⟩⟨U+0378⟩"
		);
	});

	it("leaves spaces alone, such as the one in a macOS screenshot's name", () => {
		const name = "Screenshot 2026-12-29 at 9.41.00\u202FAM.png";
		expect(visibleText(name)).toBe(name);
	});

	it("keeps line breaks and tabs, and drops the CR of a Windows line end", () => {
		expect(visibleText("a\n\tb\r\nc\rd")).toBe("a\n\tb\nc⟨U+000D⟩d");
	});

	it("leaves ordinary text and emoji alone", () => {
		const text = "Città 東京 ❤️ 👩‍💻 👍🏽 🏳️‍🌈 👩🏽‍🚀 1️⃣";
		expect(visibleText(text)).toBe(text);
	});

	it("writes out a joiner or selector that is not part of an emoji", () => {
		expect(visibleText("a\u200Db c\uFE0F")).toBe("a⟨U+200D⟩b c⟨U+FE0F⟩");
	});
});
