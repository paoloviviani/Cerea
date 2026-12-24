import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

export const projectSchema = z
	.object({
		id: z.string(),
		name: z.string(),
		shared: z.boolean().describe("Whether others can see it too."),
		role: openEnum(["owner", "member"]),
		description: z.string(),
		conversationCount: z.number().int().describe("The user's own conversations in it."),
		knowledgeBaseIds: z.array(z.string()).describe("The linked knowledge bases."),
		indexPastChats: z.boolean(),
		hasSearchSpace: z
			.boolean()
			.describe("Whether it has files or an index of its own, which are deleted with it."),
		updatedAt: z.string(),
	})
	.meta({ id: "Project" });

export const listProjectsEndpoint = defineEndpoint({
	name: "listProjects",
	method: "GET",
	path: "/api/v3/projects",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "The projects the user owns or was given, latest changed first. Needs an account.",
	query: z.object(pageQuery(50, 100)),
	errors: ["invalid_cursor"],
	response: pageOf(projectSchema),
});
