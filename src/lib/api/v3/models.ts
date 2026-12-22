import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";
import { REASONING_EFFORTS } from "#lib/utils/reasoningEfforts.ts";

const model = z
	.object({
		id: z
			.string()
			.describe(
				"May contain slashes. In a path, percent-encode it as one segment (`/` is `%2F`), as generated clients do."
			),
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
				"The user's default for a new chat. None is when the default is a custom model (see the settings)."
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
	query: z.object(pageQuery(100, 200)),
	errors: ["invalid_cursor"],
	response: pageOf(model),
});

export const getModelEndpoint = defineEndpoint({
	name: "getModel",
	method: "GET",
	path: "/api/v3/models/{id}",
	area: "models",
	access: "user",
	recentSignIn: false,
	summary: "One model this user may choose.",
	params: z.object({ id: z.string().min(1).max(300) }),
	errors: ["not_found"],
	response: model,
});
