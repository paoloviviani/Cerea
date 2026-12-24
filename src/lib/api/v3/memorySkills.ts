/**
 * What the assistant remembers about the user, and the user's skills. No server imports.
 *
 * Whether memory is used in chats is the user's `memoryEnabled` in `/settings`.
 */
import { z } from "zod";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";
import { MEMORY_TEXT_MAX_CHARS } from "#lib/types/Memory.ts";
import { SKILL_CONTENT_MAX_CHARS } from "#lib/types/Skill.ts";

/** The largest zip of a skill; the server's limit for a request is what bounds it. */
export const SKILL_IMPORT_MAX_REQUEST_BYTES = 15 * 1024 * 1024;

const memory = z
	.object({
		id: z.string(),
		text: z.string(),
		source: openEnum(["model", "user"], "`model`: the assistant wrote it in a chat."),
		conversationId: z.string().optional().describe("The chat the assistant wrote it in."),
		inPrompt: z
			.boolean()
			.describe(
				"Sent to the model with each message. When all do not fit, the oldest are left out."
			),
		createdAt: z.string(),
		updatedAt: z.string(),
	})
	.meta({ id: "Memory" });

const skill = z
	.object({
		id: z.string(),
		name: z.string(),
		description: z.string(),
		scope: openEnum(
			["user", "deployment"],
			"`deployment`: offered to everybody by an administrator, and read-only here."
		),
		enabled: z.boolean(),
		updatedAt: z.string(),
		files: z.array(z.string()).describe("Paths of the files beside its instructions."),
		builtin: z
			.object({ changed: z.boolean(), newerAvailable: z.boolean() })
			.optional()
			.describe(
				"For a `deployment` skill that ships with Cerea: whether an administrator changed it, and whether a newer version ships."
			),
	})
	.meta({ id: "Skill" });

const skillDetail = skill.extend({ content: z.string().describe("The SKILL.md text.") }).meta({
	id: "SkillDetail",
});

const id = z.string();
const params = z.object({ id });
const content = z
	.string()
	.trim()
	.min(1)
	.max(SKILL_CONTENT_MAX_CHARS)
	.describe("A whole SKILL.md, its `name` and `description` frontmatter included.");
const filePath = z.string().min(1).max(1024).describe("One of the skill's `files`.");
const text = z.string().trim().min(1).max(MEMORY_TEXT_MAX_CHARS);

const common = { area: "account", access: "user", recentSignIn: false } as const;

export const listMemoriesEndpoint = defineEndpoint({
	...common,
	name: "listMemories",
	method: "GET",
	path: "/api/v3/memories",
	summary: "What the assistant remembers about the user, oldest first.",
	query: z.object(pageQuery(100, 200)),
	errors: ["not_found", "invalid_cursor"],
	response: pageOf(memory),
});

export const createMemoryEndpoint = defineEndpoint({
	...common,
	name: "createMemory",
	method: "POST",
	path: "/api/v3/memories",
	summary:
		"Add something to remember. One already there is answered as it is. `limit_reached` when memory is full.",
	body: z.object({ text }),
	maxBodyBytes: 8192,
	status: 201,
	errors: ["not_found", "limit_reached"],
	response: memory,
});

export const updateMemoryEndpoint = defineEndpoint({
	...common,
	name: "updateMemory",
	method: "PATCH",
	path: "/api/v3/memories/{id}",
	summary: "Rewrite one memory.",
	params,
	body: z.object({ text }),
	maxBodyBytes: 8192,
	errors: ["not_found"],
	response: memory,
});

export const deleteMemoryEndpoint = defineEndpoint({
	...common,
	name: "deleteMemory",
	method: "DELETE",
	path: "/api/v3/memories/{id}",
	summary: "Forget one memory. Also works when memory is turned off.",
	params,
	status: 204,
	errors: ["not_found"],
	response: z.undefined(),
});

export const listSkillsEndpoint = defineEndpoint({
	...common,
	name: "listSkills",
	method: "GET",
	path: "/api/v3/skills",
	summary: "The user's own skills, then the deployment's, each by name.",
	query: z.object(pageQuery(100, 500)),
	errors: ["invalid_cursor"],
	response: pageOf(skill),
});

export const getSkillEndpoint = defineEndpoint({
	...common,
	name: "getSkill",
	method: "GET",
	path: "/api/v3/skills/{id}",
	summary: "One skill with its instructions.",
	params,
	errors: ["not_found"],
	response: skillDetail,
});

export const createSkillEndpoint = defineEndpoint({
	...common,
	name: "createSkill",
	method: "POST",
	path: "/api/v3/skills",
	summary: "Add a skill of the user's own. A name the user already has answers `conflict`.",
	body: z.object({ content }),
	maxBodyBytes: 512 * 1024,
	status: 201,
	errors: ["conflict"],
	response: skill,
});

export const importSkillEndpoint = defineEndpoint({
	...common,
	name: "importSkill",
	method: "POST",
	path: "/api/v3/skills/import",
	summary:
		"Add a skill of the user's own from a zip of its folder: `SKILL.md`, with `scripts/`, `references/` and `assets/`. A name the user already has answers `conflict`.",
	bodyType: "multipart",
	maxBodyBytes: SKILL_IMPORT_MAX_REQUEST_BYTES,
	body: z.object({ file: z.file().describe("The zip.") }),
	status: 201,
	errors: ["conflict"],
	response: skill,
});

export const updateSkillEndpoint = defineEndpoint({
	...common,
	name: "updateSkill",
	method: "PATCH",
	path: "/api/v3/skills/{id}",
	summary:
		"Change one of the user's own skills or switch it on or off. A `deployment` skill answers `forbidden`.",
	params,
	body: z.object({ content: content.optional(), enabled: z.boolean().optional() }),
	maxBodyBytes: 512 * 1024,
	errors: ["not_found", "forbidden", "conflict"],
	response: skill,
});

export const deleteSkillEndpoint = defineEndpoint({
	...common,
	name: "deleteSkill",
	method: "DELETE",
	path: "/api/v3/skills/{id}",
	summary: "Remove one of the user's own skills.",
	params,
	status: 204,
	errors: ["not_found", "forbidden"],
	response: z.undefined(),
});

export const getSkillFileEndpoint = defineEndpoint({
	...common,
	name: "getSkillFile",
	method: "GET",
	path: "/api/v3/skills/{id}/files",
	summary: "One bundled file of a skill.",
	params,
	query: z.object({ path: filePath }),
	errors: ["not_found"],
	response: z.object({
		path: z.string(),
		content: z.string(),
		encoding: openEnum(["utf-8", "base64"], "`base64` for a file that is not text."),
	}),
});

export const deleteSkillFileEndpoint = defineEndpoint({
	...common,
	name: "deleteSkillFile",
	method: "DELETE",
	path: "/api/v3/skills/{id}/files",
	summary: "Remove one bundled file from a skill of the user's own, and answer the skill.",
	params,
	query: z.object({ path: filePath }),
	errors: ["not_found", "forbidden"],
	response: skill,
});

export const memorySkillsEndpoints: readonly Endpoint[] = [
	listMemoriesEndpoint,
	createMemoryEndpoint,
	updateMemoryEndpoint,
	deleteMemoryEndpoint,
	listSkillsEndpoint,
	getSkillEndpoint,
	createSkillEndpoint,
	importSkillEndpoint,
	updateSkillEndpoint,
	deleteSkillEndpoint,
	getSkillFileEndpoint,
	deleteSkillFileEndpoint,
];
