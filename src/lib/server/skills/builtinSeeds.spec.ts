/**
 * Built-in skills: the directory-based definitions, bundled files, and the
 * seedHash upgrade rule.
 *
 * Seeds are bootstrap; the upgrade is bounded by what the row says about
 * itself. These specs craft rows directly (an older definition with its
 * matching hash; an edited one; a legacy row without a hash) and hold the
 * rule to its promises: an unedited row upgrades, an edited row is never
 * touched, and the enabled toggle survives every path.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "$lib/server/database";
import type { Skill } from "$lib/types/Skill";
import { builtinSkillHash, listBuiltinSkills, resetBuiltinSkillCache } from "./builtinSkills";
import {
	builtinSkillStatus,
	ensureDeploymentSeeds,
	findSkillBody,
	findSkillFile,
	listAdminSkills,
	listDeploymentSkills,
	restoreBuiltinSkill,
	resetAdminSkillCache,
	resetSeedEnsured,
	skillsAvailable,
} from "./service";
import { isParsedSkill, parseSkill } from "./parse";

beforeAll(async () => {
	await ready;
}, 30000);

const INLINE_SEEDS = ["csv-shaping", "report-writing", "json-shaping"];
const DIRECTORY_SKILLS = [
	"business-writing",
	"cerea",
	"charts",
	"data-analysis",
	"excel",
	"pdf",
	"pdf-tools",
	"powerpoint",
	"slides",
	"themes",
	"weather",
	"word",
];

/** The current definition of one built-in, by name. */
function definition(name: string) {
	const builtin = listBuiltinSkills().find((skill) => skill.name === name);
	if (!builtin) throw new Error(`no built-in named ${name}`);
	return builtin;
}

/** A deployment row as it would exist in the field, with overrides. */
function row(overrides: Partial<Skill> & Pick<Skill, "name" | "description" | "content">): Skill {
	return {
		_id: new ObjectId(),
		userId: new ObjectId(),
		scope: "deployment",
		enabled: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	} as Skill;
}

beforeEach(async () => {
	// This file owns the deployment rows wholesale: every case starts from a
	// clean store and re-seeds what it needs. Sibling spec files run
	// serially (no-file-parallelism) and create their own rows per test.
	await collections.skills.deleteMany({ scope: "deployment" });
	resetSeedEnsured();
	resetAdminSkillCache();
	resetBuiltinSkillCache();
}, 20000);

afterEach(async () => {
	// Leave no deployment rows behind: a custom row left here would count as
	// an available skill in sibling specs that expect none.
	await collections.skills.deleteMany({ scope: "deployment" });
	const previous = process.env.CHAT_SKILLS_DISABLED;
	if (previous === undefined) delete process.env.CHAT_SKILLS_DISABLED;
	else process.env.CHAT_SKILLS_DISABLED = previous;
	resetAdminSkillCache();
	resetBuiltinSkillCache();
	resetSeedEnsured();
});

describe("the built-in definitions", () => {
	it("are the three inline seeds plus the nine directories, all valid", () => {
		const builtins = listBuiltinSkills();
		expect(builtins.map((skill) => skill.name).sort()).toEqual(
			[...INLINE_SEEDS, ...DIRECTORY_SKILLS].sort()
		);
		for (const builtin of builtins) {
			expect(isParsedSkill(parseSkill(builtin.content)), builtin.name).toBe(true);
		}
	});

	it("carry bundled files on the directory skills", () => {
		expect(definition("pdf-tools").files.map((file) => file.path)).toContain(
			"scripts/pdf_tools.py"
		);
		expect(definition("powerpoint").files.map((file) => file.path)).toEqual(
			expect.arrayContaining(["scripts/generate.py", "scripts/edit.py", "scripts/validate.py"])
		);
		// generate.py must stay under the load_skill_file truncation cap —
		// a file past it arrives elided to the model.
		const generateScript = definition("powerpoint").files.find(
			(file) => file.path === "scripts/generate.py"
		);
		expect(generateScript?.content.length ?? 0).toBeLessThan(20_000);
		// The office editing helpers ship as small cooperating files (each one under
		// the same cap) so the model can load every one of them whole.
		for (const [skill, paths] of [
			["word", ["scripts/docx_edit.py", "scripts/docx_tables.py", "scripts/docx_verify.py"]],
			["powerpoint", ["scripts/pptx_edit.py", "scripts/pptx_slides.py", "scripts/pptx_verify.py"]],
			["excel", ["scripts/xlsx_patch.py"]],
		] as const) {
			for (const bundled of paths) {
				const file = definition(skill).files.find((candidate) => candidate.path === bundled);
				expect(file, `${skill}/${bundled}`).toBeDefined();
				expect(file?.content.length ?? 0, `${skill}/${bundled}`).toBeLessThan(20_000);
			}
		}
		// The document tools are the one way when they are offered (ADR 0103); the in-sandbox
		// helpers stay bundled as the labelled fallback (see officeSkills.spec.ts for the wording).
		for (const skill of ["word", "excel", "powerpoint", "pdf"]) {
			const body = definition(skill).content;
			expect(body, skill).toContain("ONLY way");
			expect(
				definition(skill).files.map((file) => file.path),
				skill
			).toContain("references/fallback.md");
		}
		for (const builtin of listBuiltinSkills()) {
			expect(
				builtin.files.filter((file) => file.path.includes("__pycache__")),
				builtin.name
			).toEqual([]);
		}
		expect(definition("themes").files.map((file) => file.path)).toContain(
			"references/themes/modern-minimalist.md"
		);
	});

	it("hash is stable across calls and file order, and moves with any change", () => {
		const content = "---\nname: hash-probe\ndescription: Hash stability.\n---\n\nBody.";
		const first = { path: "scripts/a.py", content: "one" };
		const second = { path: "scripts/b.py", content: "two" };
		const files = [first, second];
		expect(builtinSkillHash(content, files)).toBe(builtinSkillHash(content, [...files].reverse()));
		expect(builtinSkillHash(content, files)).not.toBe(builtinSkillHash(`${content}!`, files));
		expect(builtinSkillHash(content, files)).not.toBe(
			builtinSkillHash(content, [first, { path: "scripts/b.py", content: "two!" }])
		);
	});
});

describe("seed bootstrap", () => {
	it("seeds every built-in with its hash; directory skills keep their files", async () => {
		await ensureDeploymentSeeds();
		const rows = await listDeploymentSkills();
		expect(rows.map((row) => row.name).sort()).toEqual(
			[...INLINE_SEEDS, ...DIRECTORY_SKILLS].sort()
		);
		for (const seeded of rows) {
			const builtin = definition(seeded.name);
			expect(seeded.seedHash).toBe(builtin.hash);
			expect((seeded.files ?? []).map((file) => file.path).sort()).toEqual(
				builtin.files.map((file) => file.path).sort()
			);
		}
		expect(
			listAdminSkills()
				.map((skill) => skill.name)
				.sort()
		).toEqual([...INLINE_SEEDS, ...DIRECTORY_SKILLS].sort());
	});

	it("is idempotent: a second pass inserts nothing", async () => {
		await ensureDeploymentSeeds();
		await ensureDeploymentSeeds();
		expect(await collections.skills.countDocuments({ scope: "deployment" })).toBe(
			INLINE_SEEDS.length + DIRECTORY_SKILLS.length
		);
	});
});

describe("the seedHash upgrade rule", () => {
	it("replaces an unedited row with the newer definition, keeping enabled", async () => {
		const builtin = definition("weather");
		const older = `${builtin.content}\n\n<!-- an older shipped revision -->`;
		await collections.skills.insertOne(
			row({
				name: "weather",
				description: "older description",
				content: older,
				enabled: false,
				seedHash: builtinSkillHash(older, []),
			})
		);
		await resetSeedEnsured();
		await ensureDeploymentSeeds();
		const upgraded = await collections.skills.findOne({ scope: "deployment", name: "weather" });
		expect(upgraded?.content).toBe(builtin.content);
		expect(upgraded?.description).toBe(builtin.description);
		expect(upgraded?.seedHash).toBe(builtin.hash);
		expect(upgraded?.files ?? []).toEqual([]);
		expect(upgraded?.enabled).toBe(false);
	});

	it("upgrades a row seeded from the long definition to the lean one, new references/ files included", async () => {
		const builtin = definition("powerpoint");
		// the shape before #587: a long SKILL.md with the fallback inside, no references/fallback.md
		const olderContent = `${builtin.content}\n\n## Fallback: the old inline section\n`;
		const olderFiles = builtin.files.filter((file) => file.path !== "references/fallback.md");
		expect(olderFiles.length).toBe(builtin.files.length - 1);
		await collections.skills.insertOne(
			row({
				name: "powerpoint",
				description: "older description",
				content: olderContent,
				files: olderFiles,
				seedHash: builtinSkillHash(olderContent, olderFiles),
			})
		);
		await resetSeedEnsured();
		await ensureDeploymentSeeds();
		const upgraded = await collections.skills.findOne({ scope: "deployment", name: "powerpoint" });
		expect(upgraded?.content).toBe(builtin.content);
		expect(upgraded?.seedHash).toBe(builtin.hash);
		expect(upgraded?.files?.map((file) => file.path)).toContain("references/fallback.md");
		const file = await findSkillFile(undefined, "powerpoint", "references/fallback.md");
		expect(file?.content).toContain("Read this file only if `doc_create` is NOT in your tool list");
	});

	it("never touches a row an administrator has edited", async () => {
		const builtin = definition("weather");
		await collections.skills.insertOne(
			row({
				name: "weather",
				description: "The admin's own wording.",
				content: "---\nname: pdf\ndescription: Edited by an admin.\n---\n\nCustom body.",
				seedHash: builtin.hash,
			})
		);
		await resetSeedEnsured();
		await ensureDeploymentSeeds();
		const kept = await collections.skills.findOne({ scope: "deployment", name: "weather" });
		expect(kept?.description).toBe("The admin's own wording.");
		expect(kept?.content).toContain("Custom body.");
		expect(kept?.seedHash).toBe(builtin.hash);
	});

	it("leaves a row whose files diverge from its recorded hash", async () => {
		// The equality filter compares files too: a row whose files differ
		// from what its seedHash describes is an edit, and must survive.
		const builtin = definition("excel");
		const older = `${builtin.content}\n\n<!-- older -->`;
		const handAdded = {
			path: "references/examples/openpyxl/hand-added.py",
			content: "# an admin's addition",
		};
		await collections.skills.insertOne(
			row({
				name: "excel",
				description: builtin.description,
				content: older,
				seedHash: builtinSkillHash(older, []),
				files: [handAdded],
			})
		);
		await resetSeedEnsured();
		await ensureDeploymentSeeds();
		const kept = await collections.skills.findOne({ scope: "deployment", name: "excel" });
		expect(kept?.content).toBe(older);
		expect(kept?.files?.map((file) => file.path)).toEqual([handAdded.path]);
	});

	it("stamps a legacy row that still matches the current definition", async () => {
		const builtin = definition("csv-shaping");
		await collections.skills.insertOne(
			row({
				name: "csv-shaping",
				description: builtin.description,
				content: builtin.content,
			})
		);
		await resetSeedEnsured();
		await ensureDeploymentSeeds();
		const stamped = await collections.skills.findOne({ scope: "deployment", name: "csv-shaping" });
		expect(stamped?.content).toBe(builtin.content);
		expect(stamped?.seedHash).toBe(builtin.hash);
	});

	it("leaves a legacy row whose content has diverged", async () => {
		await collections.skills.insertOne(
			row({
				name: "csv-shaping",
				description: "Reshaped by hand.",
				content: "---\nname: csv-shaping\ndescription: Hand-kept.\n---\n\nLocal rules.",
			})
		);
		await resetSeedEnsured();
		await ensureDeploymentSeeds();
		const kept = await collections.skills.findOne({ scope: "deployment", name: "csv-shaping" });
		expect(kept?.description).toBe("Reshaped by hand.");
		expect(kept?.seedHash).toBeUndefined();
	});
});

describe("turn-time resolution of built-ins", () => {
	it("serves a bundled file from a seeded row through findSkillFile", async () => {
		await ensureDeploymentSeeds();
		const file = await findSkillFile(undefined, "pdf-tools", "scripts/pdf_tools.py");
		expect(file?.content).toContain("def merge_pdfs");
		expect(await findSkillFile(undefined, "pdf-tools", "scripts/nope.py")).toBeUndefined();
		expect(await findSkillFile(undefined, "no-such-skill", "scripts/pdf_tools.py")).toBeUndefined();
	});

	it("resolves a directory built-in's body through the code fallback", async () => {
		// No rows at all: the in-memory definition stands in for the store.
		const resolved = await findSkillBody(undefined, "powerpoint");
		expect(resolved?.owner).toBe("admin");
		expect(resolved?.body).toContain("PowerPoint from layouts");
	});

	it("the kill switch filters built-ins by name", async () => {
		process.env.CHAT_SKILLS_DISABLED = "powerpoint,pdf-tools";
		resetAdminSkillCache();
		expect(await findSkillBody(undefined, "powerpoint")).toBeUndefined();
		expect(await findSkillFile(undefined, "pdf-tools", "scripts/pdf_tools.py")).toBeUndefined();
		expect((await listDeploymentSkills()).some((row) => row.name === "powerpoint")).toBe(false);
		expect(await skillsAvailable(undefined)).toBe(true);
	});
});

describe("the cerea built-in", () => {
	it("is listed and its documentation links point to published pages", async () => {
		const { readFileSync } = await import("node:fs");
		const { resolve } = await import("node:path");
		const skill = definition("cerea");
		expect(skill.description).toMatch(/what you can do/i);
		const root = resolve(__dirname, "../../../..");
		const nav = readFileSync(resolve(root, "mkdocs.yml"), "utf8");
		const base = "https://paoloviviani.github.io/Cerea/docs/";
		const links = [
			...skill.content.matchAll(/https:\/\/paoloviviani\.github\.io\/Cerea\/docs\/([a-z-]*)\/?/g),
		];
		const pages = links.map((m) => m[1]).filter(Boolean);
		expect(pages.length).toBeGreaterThan(5);
		for (const page of pages) {
			expect(() => readFileSync(resolve(root, "docs", `${page}.md`))).not.toThrow();
			expect(nav).toContain(`${page}.md`);
		}
		expect(skill.content).toContain(base);
	});
});

describe("the changed-here status of a built-in row", () => {
	const older = (name: string) =>
		`${definition(name).content}\n\n<!-- an older shipped revision -->`;

	it("is untouched for a row still equal to what it was seeded from", () => {
		const builtin = definition("weather");
		const status = builtinSkillStatus(
			row({ name: "weather", description: "", content: builtin.content, seedHash: builtin.hash })
		);
		expect(status).toEqual({ changed: false, newerAvailable: false });
	});

	it("is untouched, not changed, when the seed is an older shipped version nobody edited", () => {
		const content = older("weather");
		const status = builtinSkillStatus(
			row({ name: "weather", description: "", content, seedHash: builtinSkillHash(content, []) })
		);
		expect(status?.changed).toBe(false);
	});

	it("is changed when an administrator edited it, with no newer version when the seed is current", () => {
		const builtin = definition("weather");
		const status = builtinSkillStatus(
			row({
				name: "weather",
				description: "",
				content: `${builtin.content}\nMine.`,
				seedHash: builtin.hash,
			})
		);
		expect(status).toEqual({ changed: true, newerAvailable: false });
	});

	it("is changed with a newer version when it was edited and the seed is older than the shipped one", () => {
		const base = older("weather");
		const status = builtinSkillStatus(
			row({
				name: "weather",
				description: "",
				content: `${base}\nMine.`,
				seedHash: builtinSkillHash(base, []),
			})
		);
		expect(status).toEqual({ changed: true, newerAvailable: true });
	});

	it("counts changed bundled files as an edit", () => {
		const builtin = definition("excel");
		const files = [...builtin.files, { path: "references/hand-added.md", content: "x" }];
		const status = builtinSkillStatus(
			row({
				name: "excel",
				description: "",
				content: builtin.content,
				files,
				seedHash: builtin.hash,
			})
		);
		expect(status?.changed).toBe(true);
	});

	it("treats a row with no seed hash as changed unless it equals the shipped definition", () => {
		const builtin = definition("weather");
		expect(
			builtinSkillStatus(row({ name: "weather", description: "", content: builtin.content }))
				?.changed
		).toBe(false);
		expect(
			builtinSkillStatus(
				row({ name: "weather", description: "", content: `${builtin.content}\nMine.` })
			)?.changed
		).toBe(true);
	});

	it("is absent for a skill that did not ship, and for a user skill", () => {
		expect(builtinSkillStatus(row({ name: "my-own", description: "", content: "x" }))).toBeNull();
		expect(
			builtinSkillStatus(
				row({ name: "weather", description: "", content: "x", scope: "user" as Skill["scope"] })
			)
		).toBeNull();
	});
});

describe("restoring the shipped version", () => {
	it("replaces content and files, sets the seed hash, keeps enabled, and makes the row upgradable again", async () => {
		const builtin = definition("excel");
		const inserted = row({
			name: "excel",
			description: "mine",
			content: "---\nname: excel\ndescription: mine\n---\n\nEdited.",
			enabled: false,
			seedHash: builtin.hash,
			files: [{ path: "references/hand-added.md", content: "x" }],
		});
		await collections.skills.insertOne(inserted);
		const restored = await restoreBuiltinSkill(inserted._id);
		expect(restored.content).toBe(builtin.content);
		expect(restored.description).toBe(builtin.description);
		expect(restored.seedHash).toBe(builtin.hash);
		expect(restored.enabled).toBe(false);
		expect(restored.files ?? []).toEqual(builtin.files);
		expect(builtinSkillStatus(restored)).toEqual({ changed: false, newerAvailable: false });

		// Upgradable again: a newer shipped definition would now replace it.
		const older = `${builtin.content}\n\n<!-- older -->`;
		await collections.skills.updateOne(
			{ _id: inserted._id },
			{ $set: { content: older, seedHash: builtinSkillHash(older, []) }, $unset: { files: "" } }
		);
		resetSeedEnsured();
		await ensureDeploymentSeeds();
		const after = await collections.skills.findOne({ _id: inserted._id });
		expect(after?.content).toBe(builtin.content);
	});

	it("refuses a row that did not ship", async () => {
		const custom = row({ name: "my-own", description: "d", content: "x" });
		await collections.skills.insertOne(custom);
		await expect(restoreBuiltinSkill(custom._id)).rejects.toThrow(/did not come with the product/);
	});
});
