import { z } from "zod";
import { defineEndpoint } from "./define.ts";

export const openApiEndpoint = defineEndpoint({
	name: "getOpenApi",
	method: "GET",
	path: "/api/v3/openapi.json",
	area: "server",
	access: "public",
	recentSignIn: false,
	summary: "This document.",
	errors: [],
	ownResponse: true,
	response: z.record(z.string(), z.unknown()).describe("An OpenAPI 3.1 document."),
});
