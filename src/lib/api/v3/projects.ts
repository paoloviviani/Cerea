import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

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
	response: pageOf(
		z
			.object({
				id: z.string(),
				name: z.string(),
				shared: z.boolean().describe("Whether others can see it too."),
				role: openEnum(["owner", "member"]),
			})
			.meta({ id: "Project" })
	),
});
