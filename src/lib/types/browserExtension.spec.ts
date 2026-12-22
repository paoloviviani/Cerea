import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const version = (file: string): string => JSON.parse(readFileSync(file, "utf8")).version;

describe("the browser extension", () => {
	// `kit/tools/pin --cerea X.Y.Z` writes the manifest's version at a release.
	it("carries the version of package.json", () => {
		expect(version("extension/manifest.json")).toBe(version("package.json"));
	});
});
