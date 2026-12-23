import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import {
	CUSTOM_MODEL_DESCRIPTION_MAX,
	CUSTOM_MODEL_NAME_MAX,
	CUSTOM_MODEL_PROMPT_MAX,
} from "#lib/types/CustomModel.ts";

const customModel = z
	.object({
		id: z.string().describe("Use it wherever a model id is chosen."),
		name: z.string(),
		description: z.string().nullable(),
		baseModelId: z.string().describe("The model it runs on; its abilities are this one's."),
		systemPrompt: z.string(),
		createdAt: z.string(),
		updatedAt: z.string(),
	})
	.meta({ id: "CustomModel" });

const fields = {
	name: z.string().trim().min(1).max(CUSTOM_MODEL_NAME_MAX),
	baseModelId: z.string().min(1).max(300),
	systemPrompt: z.string().trim().min(1).max(CUSTOM_MODEL_PROMPT_MAX),
	description: z
		.string()
		.trim()
		.max(CUSTOM_MODEL_DESCRIPTION_MAX)
		.nullable()
		.optional()
		.describe("Null or empty means none."),
};

const params = z.object({ id: z.string().min(1).max(40) });

const common = {
	area: "models",
	access: "user",
	recentSignIn: false,
} as const;

export const listCustomModelsEndpoint = defineEndpoint({
	...common,
	name: "listCustomModels",
	method: "GET",
	path: "/api/v3/custom-models",
	summary: "The user's custom models, by name.",
	query: z.object(pageQuery(50, 100)),
	errors: ["invalid_cursor"],
	response: pageOf(customModel),
});

export const createCustomModelEndpoint = defineEndpoint({
	...common,
	name: "createCustomModel",
	method: "POST",
	path: "/api/v3/custom-models",
	summary: "Make a custom model: a base model and a system prompt.",
	body: z.object(fields),
	status: 201,
	errors: ["conflict"],
	response: customModel,
});

export const getCustomModelEndpoint = defineEndpoint({
	...common,
	name: "getCustomModel",
	method: "GET",
	path: "/api/v3/custom-models/{id}",
	summary: "One custom model.",
	params,
	errors: ["not_found"],
	response: customModel,
});

export const updateCustomModelEndpoint = defineEndpoint({
	...common,
	name: "updateCustomModel",
	method: "PATCH",
	path: "/api/v3/custom-models/{id}",
	summary: "Change a custom model. Only the fields sent change.",
	params,
	body: z.object(fields).partial(),
	errors: ["not_found", "conflict"],
	response: customModel,
});

export const deleteCustomModelEndpoint = defineEndpoint({
	...common,
	name: "deleteCustomModel",
	method: "DELETE",
	path: "/api/v3/custom-models/{id}",
	summary: "Delete a custom model. Chats on it move to its base model.",
	params,
	status: 204,
	errors: ["not_found"],
	response: z.undefined(),
});
