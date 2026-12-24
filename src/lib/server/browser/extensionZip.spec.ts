import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { extensionZip } from "./extensionZip";

const DIR = fileURLToPath(new URL("../../../../extension", import.meta.url));
const root = fileURLToPath(new URL("../../../../package.json", import.meta.url));

/** Not part of what a browser loads. */
const LEFT_OUT = ["test", "tsconfig.json", "README.md"];

function onDisk(dir = DIR): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		const name = relative(DIR, path).split(sep).join("/");
		if (LEFT_OUT.includes(name)) return [];
		return entry.isDirectory() ? onDisk(path) : [name];
	});
}

describe("the extension's zip", () => {
	const files = unzipSync(extensionZip().bytes);

	it("holds every file of extension/ that a browser loads, at the root", () => {
		// A file missing here needs a pattern in extensionZip.ts.
		expect(Object.keys(files).sort()).toEqual(onDisk().sort());
		expect(files["manifest.json"]).toBeDefined();
	});

	it("holds each file byte for byte", () => {
		for (const [name, bytes] of Object.entries(files)) {
			expect(Buffer.from(bytes).equals(readFileSync(join(DIR, name))), name).toBe(true);
		}
	});

	it("carries the app's version", () => {
		const manifest = JSON.parse(Buffer.from(files["manifest.json"]).toString("utf8"));
		expect(manifest.version).toBe(JSON.parse(readFileSync(root, "utf8")).version);
	});

	it("is built once, with stable bytes and a tag", async () => {
		expect(extensionZip()).toBe(extensionZip());
		expect(extensionZip().etag).toMatch(/^"[\w-]+"$/);
	});
});
