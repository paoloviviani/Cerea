import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";
import { REASONING_EFFORTS } from "#lib/utils/reasoningEfforts.ts";

const model = z
	.object({
		id: z.string().describe("May contain slashes: it goes in a query or a body, never a path."),
		name: z.string(),
		description: z.string().nullable(),
		abilities: z
			.object({
				images: z.boolean(),
				tools: z.boolean(),
				reasoning: z.boolean(),
				reasoningEfforts: z
					.array(openEnum(REASONING_EFFORTS))
					.describe("The effort levels to offer, lowest first. Empty without reasoning."),
			})
			.describe("As a chat of this user gets them: their own switches in the settings count."),
		contextLength: z.number().int().nullable().describe("In tokens. Null when not known."),
		isDefault: z
			.boolean()
			.describe(
				"The user's default for a new chat. None is when the default is a custom model, or the user has none they may use (see the settings)."
			),
		unlisted: z.boolean().describe("Not offered in pickers. Listed models are always false."),
	})
	.meta({ id: "Model" });

export const listModelsEndpoint = defineEndpoint({
	name: "listModels",
	method: "GET",
	path: "/api/v3/models",
	area: "models",
	access: "user",
	recentSignIn: false,
	summary: "The models this user may choose, in the picker's order. Custom models are apart.",
	query: z.object({
		id: z
			.string()
			.min(1)
			.max(300)
			.optional()
			.describe("Only this model: an empty list when the user may not choose it."),
		...pageQuery(100, 200),
	}),
	errors: ["invalid_cursor"],
	response: pageOf(model),
});
