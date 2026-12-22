import { describe, expect, it } from "vitest";
import { BROWSER_EXTENSION_ID } from "#lib/types/browserExtension.ts";
import { frameAncestorsPolicy } from "./frameAncestors";

describe("frameAncestorsPolicy", () => {
	it("allows only this origin by default, with no third-party host", () => {
		for (const v of [false]) {
			const policy = frameAncestorsPolicy(v);
			expect(policy).toBe("frame-ancestors 'self';");
			expect(policy).not.toContain("huggingface.co");
		}
	});

	it("adds only the browser extension, by its ID, where the extension can be used", () => {
		expect(frameAncestorsPolicy(false, true)).toBe(
			`frame-ancestors 'self' chrome-extension://${BROWSER_EXTENSION_ID};`
		);
		expect(frameAncestorsPolicy(true, true)).toBeNull();
	});

	it("sends no header when embedding is explicitly allowed", () => {
		expect(frameAncestorsPolicy(true)).toBeNull();
	});
});
