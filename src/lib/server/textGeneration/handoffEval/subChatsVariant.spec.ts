/**
 * The sub-chats variants' snapshots are today's, derived. With
 * `HANDOFF_SUB_CHATS_OUT=<dir>/<variant>.json` this writes that variant's; the others, and all of
 * them without it, are checked against the committed files.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { VARIANTS } from "./cases";
import { simulateTool } from "./simulate";
import { REMOVED_TOOLS, subChatsSnapshot, WORDINGS, type Snapshot } from "./subChatsVariant";

const read = (name: string) =>
	JSON.parse(readFileSync(new URL(`prompts/${name}.json`, import.meta.url), "utf8")) as Snapshot;
const today = read("today");
const size = (s: Snapshot) => s.system.length + JSON.stringify(s.tools).length;
const names = (s: Snapshot) => s.tools.map((t) => t.function.name);

const out = process.env.HANDOFF_SUB_CHATS_OUT;
const written = out ? basename(out, ".json") : "";
if (out) {
	const snapshot = subChatsSnapshot(today, written);
	writeFileSync(out, JSON.stringify(snapshot, null, "\t") + "\n");
}

describe.each(Object.keys(WORDINGS))("hand-off eval, %s variant", (variant) => {
	const derived = subChatsSnapshot(today, variant);

	it.skipIf(written === variant)("is what the committed snapshot holds", () => {
		expect(read(variant)).toEqual(derived);
	});

	it("has hand_off and sub_chats where delegate was, and every other tool untouched", () => {
		const at = names(today).indexOf("delegate");
		expect(names(derived).slice(at, at + 2)).toEqual(["hand_off", "sub_chats"]);
		const added = ["hand_off", "sub_chats"];
		expect(derived.tools.filter((t) => !added.includes(t.function.name))).toEqual(
			today.tools.filter((t) => !REMOVED_TOOLS.includes(t.function.name))
		);
		expect(derived.system).toContain(names(derived).join(", "));
		expect(VARIANTS[variant]).toEqual(VARIANTS["sub-chats"]);
		expect(VARIANTS[variant]?.handoffTools).toEqual(["hand_off"]);
		expect(derived.commit).toBe(today.commit);
		expect(derived.variant).toBe(variant);
	});

	it("names none of the tools it replaces", () => {
		// "tasks" is also a plain word, in one skill's description that has nothing to do with this.
		const text = (derived.system + JSON.stringify(derived.tools)).replaceAll("ordinary tasks", "");
		for (const name of REMOVED_TOOLS) {
			expect(text).not.toMatch(new RegExp(`(?<![a-z_])${name}(?![a-z_])`, "i"));
		}
		expect(text).not.toMatch(/sub-?agent|helper|background[ -]task/i);
	});

	it("is no longer than today's", () => {
		expect(size(derived)).toBeLessThanOrEqual(size(today));
	});
});

describe("hand-off eval, the derivation of the sub-chats variants", () => {
	it("throws when an anchor is missing or there twice", () => {
		for (const anchor of [
			"You have access to these tools: ",
			"DELEGATION: ",
			"PARALLEL TOOL CALLS:",
		]) {
			const without = { ...today, system: today.system.replace(anchor, "") };
			expect(() => subChatsSnapshot(without, "sub-chats")).toThrow("is not in the system prompt");
			const twice = { ...today, system: `${today.system} ${anchor}` };
			expect(() => subChatsSnapshot(twice, "sub-chats")).toThrow("more than once");
		}
	});

	it("throws when the text it replaces holds another paragraph, or not those four", () => {
		const put = (before: string, text: string) => ({
			...today,
			system: today.system.replace(before, () => `${text}${before}`),
		});
		for (const before of ["DELEGATION: ", "RESEARCH: ", "PARALLEL TOOL CALLS:"]) {
			const inserted = put(before, "NEW RULES: keep this one. ");
			if (before === "DELEGATION: ") {
				// Ahead of the replaced run, so it stays.
				expect(subChatsSnapshot(inserted, "sub-chats").system).toContain(
					"NEW RULES: keep this one. "
				);
			} else {
				expect(() => subChatsSnapshot(inserted, "sub-chats")).toThrow("NEW RULES");
			}
		}
		const gone = { ...today, system: today.system.replace("HELPERS: ", "") };
		expect(() => subChatsSnapshot(gone, "sub-chats")).toThrow("must hold the headings");
	});

	it("throws for a variant with no wording", () => {
		expect(() => subChatsSnapshot(today, "today")).toThrow("no wording");
	});

	it("simulates sub_chats in a chat that has none", () => {
		expect(simulateTool({}, "sub_chats", { action: "list" })).toBe(
			"This conversation has no sub-chats."
		);
		expect(simulateTool({}, "sub_chats", { action: "archive" })).toBe(
			"This conversation has no sub-chats."
		);
		expect(simulateTool({}, "sub_chats", { action: "read", ids: ["x"] })).toBe(
			"Error: no sub-chat with that id in this conversation."
		);
	});
});
