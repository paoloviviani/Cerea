import { describe, expect, it } from "vitest";
import { askedConnectorNames, loadedConnectorNames, loadedFlags } from "./loadToolsResult.ts";

describe("loadedConnectorNames", () => {
	it("reads real names, including dots and parentheses", () => {
		const text =
			"Loaded ikmail (Infomaniak Mail). Its tools are available from now on: a.\nMaps v1.2 is already loaded: route.\nNotion: the person needs to sign in.";
		expect(loadedConnectorNames(text)).toEqual(["ikmail (Infomaniak Mail)", "Maps v1.2"]);
	});
});

const LOADED = (name: string) => `Loaded ${name}. Its tools are available from now on: a.`;
const LINES = {
	unknown: "X: no connector with that name is available.",
	suggested:
		"X: no connector with that name is available. Close names: A, B. If you meant one of these, call load_tools again with its exact name.",
	ambiguous:
		"X: ambiguous, it could be A, B. Call load_tools again with the exact name of the one you mean.",
	off: "X: the person has switched it off. Tell them they can turn it on under Resources, Connectors.",
	signin: "X: the person needs to sign in to it first, under Resources, Connectors.",
	same: "X: not available, another connector has the same name. Tell the person to rename it under Resources, Connectors.",
	unavailable: "X: could not be loaded (refused).",
};

describe("askedConnectorNames", () => {
	it("reads names as the server does", () => {
		expect(askedConnectorNames(["a", " b ", "", 3])).toEqual(["a", "b"]);
		expect(askedConnectorNames("ikmail, Notion,")).toEqual(["ikmail", "Notion"]);
		expect(askedConnectorNames(undefined)).toEqual([]);
	});
});

describe("loadedFlags", () => {
	it("reads the result by position, so a prefix of another name is not a match", () => {
		const text = `Mail: could not be loaded (refused).\n${LOADED("Mailchimp")}`;
		expect(loadedFlags(["Mail", "Mailchimp"], text)).toEqual([false, true]);
	});

	it("treats an ambiguous name as failed even when a longer one loaded", () => {
		const text = `Google: ambiguous, it could be Google Drive, Google Mail. Call load_tools again with the exact name of the one you mean.\n${LOADED("Google Drive")}`;
		expect(loadedFlags(["Google", "Google Drive"], text)).toEqual([false, true]);
	});

	it("flags exactly the failed ones in a mixed list", () => {
		const text = [LOADED("A"), LINES.unknown, "B is already loaded: t.", LINES.signin].join("\n");
		expect(loadedFlags(["A", "x", "B", "y"], text)).toEqual([true, false, true, false]);
	});

	it("counts a name given as a key", () => {
		expect(loadedFlags(["connector:abc"], LOADED("Infomaniak Mail"))).toEqual([true]);
	});

	it.each(Object.entries(LINES))("does not count a %s line as loaded", (_, line) => {
		expect(loadedFlags(["X"], line)).toEqual([false]);
	});

	it("falls back to one-to-one names when the line counts differ", () => {
		expect(loadedFlags(["Mail", "Mailchimp"], LOADED("Mailchimp") + "\nextra\nextra")).toEqual([
			false,
			true,
		]);
		expect(loadedFlags(["ikmail"], `${LOADED("ikmail (Infomaniak Mail)")}\nextra`)).toEqual([true]);
		expect(loadedFlags(["Mail", "mail", "z"], `${LOADED("Mail")}\nextra\nextra\nextra`)).toEqual([
			true,
			false,
			false,
		]);
		expect(loadedFlags(["ik"], `${LOADED("ikmail")}\nextra`)).toEqual([false]);
	});
});
