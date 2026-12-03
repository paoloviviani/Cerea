import { describe, expect, it } from "vitest";
import { appendQuote, composerQuotes } from "./composerQuote.svelte";

describe("composerQuotes", () => {
	it("holds quotes per composer key and hands each over once", () => {
		composerQuotes.add("a", "one\n\n");
		composerQuotes.add("a", "two\n\n");
		composerQuotes.add("b", "other\n\n");
		expect(composerQuotes.has("a")).toBe(true);
		expect(composerQuotes.take("a")).toBe("one\n\ntwo\n\n");
		expect(composerQuotes.take("a")).toBeNull();
		expect(composerQuotes.take("b")).toBe("other\n\n");
	});
});

describe("appendQuote", () => {
	it("puts the quote on its own block after the draft", () => {
		expect(appendQuote("", "q\n\n")).toBe("q\n\n");
		expect(appendQuote("  ", "q\n\n")).toBe("q\n\n");
		expect(appendQuote("why?", "q\n\n")).toBe("why?\n\nq\n\n");
		expect(appendQuote("why?\n", "q\n\n")).toBe("why?\n\nq\n\n");
	});
});
