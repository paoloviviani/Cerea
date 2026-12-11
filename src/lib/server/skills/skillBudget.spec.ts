/**
 * Size budget for the built-in skills (#587). A SKILL.md is the text a skill's `load_skill`
 * result puts in the conversation and replays every later turn, so it carries only what the
 * model needs each time; the rest lives in `references/` files read on demand.
 *
 * Ceilings: 12,000 characters for any SKILL.md; the six skills that were slimmed hold their
 * new size plus about 10% headroom, so a section creeping back is caught here.
 */
import { describe, expect, it } from "vitest";
import { listBuiltinSkills } from "./builtinSkills";

const HARD_CEILING = 12_000;
const SLIMMED: Record<string, number> = {
	powerpoint: 8_900,
	word: 4_800,
	excel: 5_600,
	pdf: 3_200,
	"pdf-tools": 9_000,
	slides: 4_200,
};

function bodyOf(name: string): string {
	const skill = listBuiltinSkills().find((s) => s.name === name);
	if (!skill) throw new Error(`no built-in skill ${name}`);
	return skill.content;
}

describe("built-in SKILL.md budget", () => {
	it.each(listBuiltinSkills().map((s) => s.name))("%s stays under the hard ceiling", (name) => {
		expect(bodyOf(name).length).toBeLessThanOrEqual(HARD_CEILING);
	});

	it.each(Object.entries(SLIMMED))("%s stays at its lean size (%i chars)", (name, ceiling) => {
		expect(bodyOf(name).length).toBeLessThanOrEqual(ceiling);
	});

	it("no SKILL.md claims the sandbox is standard library only (it installs packages)", () => {
		for (const { name, content } of listBuiltinSkills()) {
			if (["csv-shaping", "report-writing", "json-shaping"].includes(name)) continue; // inline seeds, stdlib by design
			expect(content, name).not.toMatch(/standard[- ]library/i);
		}
	});

	it("every references/ file a SKILL.md names is bundled", () => {
		for (const skill of listBuiltinSkills()) {
			const have = new Set(skill.files.map((f) => f.path));
			for (const [, path] of skill.content.matchAll(/`(references\/[A-Za-z0-9_./-]+\.md)`/g)) {
				if (/<|\*/.test(path)) continue;
				expect(have.has(path), `${skill.name}: ${path}`).toBe(true);
			}
		}
	});
});
