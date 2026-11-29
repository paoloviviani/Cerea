import { describe, expect, it } from "vitest";
import { redactSecretSegments } from "../src/shared/redactSecretSegments.ts";

describe("redactSecretSegments", () => {
	const vectors: [path: string, shown: string][] = [
		["/", "/"],
		["/reset/AbC123xyz_-Token9876/done", "/reset/…/done"],
		["/reset/abcdefghijklmnopq12", "/reset/abcdefghijklmnopq12"],
		["/reset/abcdefghijklmnopq123", "/reset/…"],
		["/reset/abcdefghijklmnopqrst", "/reset/abcdefghijklmnopqrst"],
		["/key/0123456789abcdef0123456789abcdef", "/key/…"],
		["/key/0123456789ABCDEF0123456789ABCDEF/x", "/key/…/x"],
		["/key/0123456789012345678901234567890", "/key/0123456789012345678901234567890"],
		["/a//AbC123xyz_-Token9876/", "/a//…/"],
		["/café/résumé", "/café/résumé"],
	];
	it("replaces only segments that look like a secret", () => {
		for (const [path, shown] of vectors) expect(redactSecretSegments(path), path).toBe(shown);
	});
});
