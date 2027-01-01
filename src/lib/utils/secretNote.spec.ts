import { describe, expect, it } from "vitest";
import { FILE_ITSELF, SECRET_FOLDER, UNREAD_WORD } from "./secretCheck";
import { secretNote } from "./secretNote";

describe("what a card says about the secret check", () => {
	it("names the key and file of a value that was found", () => {
		expect(secretNote({ key: "API_KEY", file: ".env" })).toBe(
			"This contains the value of API_KEY from .env. Only allow it if you meant to send it."
		);
	});
	it("says a file or a folder is mentioned, not that its content is there", () => {
		expect(secretNote({ key: FILE_ITSELF, file: ".env" })).toBe(
			"This mentions .env, which looks like the name of a file with secrets, and has a word that names a network command, or an address. Check whether it sends anything, and where."
		);
		expect(secretNote({ key: SECRET_FOLDER, file: ".env" })).toBe(
			"This mentions a folder with .env, which can hold secrets, and has a word that names a network command, or an address. Check whether it sends anything, and where."
		);
	});
	it("says a part could not be read, with no file", () => {
		expect(secretNote({ key: UNREAD_WORD, file: "" })).toBe(
			"This has a word that names a network command, or an address, and a part that could not be read. Check whether it sends anything, and where."
		);
	});
	it("says nothing rather than name an empty file", () => {
		expect(secretNote({ key: FILE_ITSELF, file: "" })).toBeUndefined();
		expect(secretNote({ key: SECRET_FOLDER, file: "" })).toBeUndefined();
	});
	// The keys are galopin's own words: a change there must change these.
	it("uses galopin's keys", async () => {
		const { readFile } = await import("node:fs/promises");
		const go = await readFile("agent/internal/decide/secretvalue.go", "utf8");
		for (const key of [FILE_ITSELF, UNREAD_WORD, SECRET_FOLDER]) expect(go).toContain(`"${key}"`);
	});
});
