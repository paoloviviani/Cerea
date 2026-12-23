import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	clearSentComposerDraft,
	COMPOSER_DRAFT_MAX_CHARS,
	keepUnsentSendAsDraft,
	restoresSendText,
	writeComposerDraft,
} from "./composerDraft";

const KEY = "cerea:composer-draft:code:d:a";

describe("clearSentComposerDraft", () => {
	const store = new Map<string, string>();
	const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	beforeEach(() => {
		store.clear();
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: {
				getItem: (k: string) => store.get(k) ?? null,
				setItem: (k: string, v: string) => void store.set(k, v),
				removeItem: (k: string) => void store.delete(k),
			},
		});
	});
	afterEach(() => {
		if (original) Object.defineProperty(globalThis, "localStorage", original);
		else delete (globalThis as { localStorage?: unknown }).localStorage;
	});

	it("removes the draft when it is the sent text", () => {
		store.set(KEY, "hello");
		clearSentComposerDraft(KEY, "hello");
		expect(store.has(KEY)).toBe(false);
	});

	it("ignores surrounding whitespace on either side", () => {
		store.set(KEY, "hello ");
		clearSentComposerDraft(KEY, "  hello");
		expect(store.has(KEY)).toBe(false);
	});

	it("keeps newer text stored under the key", () => {
		store.set(KEY, "the next message");
		clearSentComposerDraft(KEY, "hello");
		expect(store.get(KEY)).toBe("the next message");
	});

	it("knows a sent text longer than what is kept", () => {
		const sent = `${"a".repeat(COMPOSER_DRAFT_MAX_CHARS - 1)} and the rest`;
		writeComposerDraft(KEY, sent);
		clearSentComposerDraft(KEY, sent);
		expect(store.has(KEY)).toBe(false);
	});

	it("is a no-op when nothing is stored", () => {
		expect(() => clearSentComposerDraft(KEY, "hello")).not.toThrow();
		expect(store.size).toBe(0);
	});
});

describe("restoresSendText", () => {
	it("restores fresh sends and edits, never plain retries, resumes or empty sends", () => {
		expect(restoresSendText({ prompt: "hi" })).toBe(true);
		expect(restoresSendText({ prompt: "edited", isRetry: true })).toBe(true);
		expect(restoresSendText({ isRetry: true })).toBe(false);
		expect(restoresSendText({ prompt: "hi", resumeElicitationId: "e1" })).toBe(false);
		expect(restoresSendText({ prompt: "" })).toBe(false);
	});
});

describe("keepUnsentSendAsDraft", () => {
	const store = new Map<string, string>();
	const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	beforeEach(() => {
		store.clear();
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: {
				getItem: (k: string) => store.get(k) ?? null,
				setItem: (k: string, v: string) => void store.set(k, v),
				removeItem: (k: string) => void store.delete(k),
			},
		});
	});
	afterEach(() => {
		if (original) Object.defineProperty(globalThis, "localStorage", original);
		else delete (globalThis as { localStorage?: unknown }).localStorage;
	});

	it("stores the text of a send cut off by leaving the page", () => {
		keepUnsentSendAsDraft(KEY, "my question");
		expect(store.get(KEY)).toBe("my question");
	});

	it("goes ahead of what was typed since, once", () => {
		store.set(KEY, "newer");
		keepUnsentSendAsDraft(KEY, "my question");
		keepUnsentSendAsDraft(KEY, "my question");
		expect(store.get(KEY)).toBe("my question\n\nnewer");
	});

	it("takes the box's text over the stored one", () => {
		store.set(KEY, "old");
		expect(keepUnsentSendAsDraft(KEY, "sent", "typed")).toBe("sent\n\ntyped");
		expect(store.get(KEY)).toBe("sent\n\ntyped");
	});
});
