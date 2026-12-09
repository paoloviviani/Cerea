/**
 * The creation spec of a document format arrives with that format's skill (not in the `doc_create` definition):
 * through `load_skill` and through an `@name` mention, generated from the document service's schemas, placed
 * before the skill's fallback section, and absent for any other skill, a user's own skill or a deployment
 * without the service.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "$lib/server/database";
import fixture from "$lib/server/documents/capabilities.fixture.json";

const caps = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("$lib/server/documents/client", async (importOriginal) => {
	const real = await importOriginal<typeof import("$lib/server/documents/client")>();
	return { ...real, getCapabilities: vi.fn(async () => caps.value ?? null) };
});

const { skillLoadBuiltin } = await import("./service");
const { assembleSkillsContext } = await import("./prompt");
const { documentSpecSection, withDocumentSpec } = await import("./documentSpec");
const { MAX_REPLAYED_TOOL_OUTPUT_CHARS, MAX_REPLAYED_SKILL_CHARS } =
	await import("$lib/server/textGeneration/utils/prepareFiles");
const { LOAD_SKILL_TOOL_NAME, SKILL_FILE_MAX_CHARS } = await import("./service");
const { listBuiltinSkills } = await import("./builtinSkills");
const { createFormatSpec } = await import("$lib/server/textGeneration/builtinTools/documentTools");

beforeAll(async () => {
	await ready;
}, 30000);

const owner = new ObjectId();
const ctx = { uuid: "u", toolCallId: "t", userId: owner };

beforeEach(async () => {
	caps.value = fixture;
	await collections.skills.deleteMany({ userId: owner });
});

const load = async (name: string) => {
	const r = await skillLoadBuiltin.execute({ name }, ctx);
	if (!("resultText" in r)) throw new Error(JSON.stringify(r));
	return r.resultText;
};

describe("load_skill delivers the format's spec", () => {
	it.each([
		["word", "docx", "heading{level: integer"],
		["excel", "xlsx", "A sheet: {"],
		["powerpoint", "pptx", "A slide: {"],
		["pdf", "pdf", "heading{level: integer"],
	])("%s carries the %s spec", async (name, format, needle) => {
		const text = await load(name);
		expect(text).toContain(`## The \`doc_create\` spec for ${format}`);
		expect(text).toContain(needle);
		// first, right after the description and before the guidance
		expect(text.indexOf("## The `doc_create` spec for")).toBeLessThan(1_200);
	});

	it.each([
		["word", "docx"],
		["excel", "xlsx"],
		["powerpoint", "pptx"],
		["pdf", "pdf"],
	] as const)("%s: the whole spec survives the turn-2 replay cap", async (name, format) => {
		const text = await load(name);
		const replayed = text.slice(0, MAX_REPLAYED_TOOL_OUTPUT_CHARS);
		const spec = createFormatSpec(fixture as never, format);
		expect(replayed).toContain(spec);
	});

	it.each(["word", "excel", "powerpoint", "pdf", "pdf-tools", "slides"])(
		"%s: the whole loaded skill (spec included) survives the replay, to its last line",
		async (name) => {
			const text = await load(name);
			expect(text.length).toBeLessThan(MAX_REPLAYED_SKILL_CHARS);
			// the end of the skill is the fallback / last section: it must still be in what a later turn replays
			const last = text.trimEnd().split("\n").pop() ?? "";
			expect(text.slice(0, MAX_REPLAYED_SKILL_CHARS)).toContain(last);
		}
	);

	it("the replay exemption is keyed to the real load_skill tool name", async () => {
		const src = await import("node:fs/promises").then((fs) =>
			fs.readFile("src/lib/server/textGeneration/utils/prepareFiles.ts", "utf8")
		);
		expect(src).toContain(`const LOAD_SKILL_TOOL = "${LOAD_SKILL_TOOL_NAME}";`);
	});

	it("no bundled built-in file reaches the load_skill_file cap, so a script is never cut in the middle", () => {
		for (const skill of listBuiltinSkills()) {
			for (const file of skill.files ?? []) {
				if (file.encoding !== "base64" && !file.path.includes("__pycache__")) {
					expect(file.content.length, `${skill.name}/${file.path}`).toBeLessThan(
						SKILL_FILE_MAX_CHARS
					);
				}
			}
		}
	});

	it("adds nothing for a format the service does not list in create_formats", async () => {
		caps.value = { ...(fixture as object), create_formats: ["docx"] };
		expect(await load("word")).toContain("\n## The `doc_create` spec for docx");
		expect(await load("excel")).not.toContain("\n## The `doc_create` spec for xlsx");
	});

	it("replays byte-identically: the same result every time, whatever the turn", async () => {
		const first = await load("powerpoint");
		const again = await load("powerpoint");
		expect(again).toBe(first);
		// the replay cut is a plain prefix, so what a later turn sees is a pure function of the stored text
		expect(first.slice(0, MAX_REPLAYED_TOOL_OUTPUT_CHARS)).toBe(
			again.slice(0, MAX_REPLAYED_TOOL_OUTPUT_CHARS)
		);
	});

	it("gives each format only its own spec", async () => {
		const excel = await load("excel");
		expect(excel).not.toContain("A slide: {");
		expect(await load("powerpoint")).not.toContain("A sheet: {");
	});

	it("leaves other skills alone", async () => {
		expect(await load("themes")).not.toContain("\n## The `doc_create` spec for");
	});

	it("adds nothing without the service, or when it does not offer create", async () => {
		caps.value = null;
		expect(await load("word")).not.toContain("\n## The `doc_create` spec for");
		caps.value = { ...(fixture as object), create: false };
		expect(await load("word")).not.toContain("\n## The `doc_create` spec for");
	});
});

describe("an @mention delivers it too", () => {
	it("puts the spec in the loaded skill section of the preprompt", async () => {
		const { preprompt } = await assembleSkillsContext(owner, "make a sheet with @excel please");
		expect(preprompt).toContain("## Skill: excel");
		expect(preprompt).toContain("## The `doc_create` spec for xlsx");
	});
});

describe("documentSpecSection and withDocumentSpec", () => {
	it("is empty for a user's own skill of the same name", async () => {
		expect(await documentSpecSection("word", "user")).toBe("");
		expect(await documentSpecSection("word", "admin")).not.toBe("");
	});

	it("puts the spec first, and is a no-op without one", () => {
		expect(withDocumentSpec("body", "\n\n## S\nspec")).toBe("## S\nspec\n\nbody");
		expect(withDocumentSpec("body", "")).toBe("body");
	});
});
