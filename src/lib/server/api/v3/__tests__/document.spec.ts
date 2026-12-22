import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineEndpoint } from "#lib/api/v3/define.ts";
import { buildOpenApi } from "#lib/api/v3/document.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import { openEnum } from "#lib/api/v3/schema.ts";

const committed = readFileSync(
	fileURLToPath(new URL("../../../../../../docs/api/openapi-v3.json", import.meta.url)),
	"utf8"
);

type Json = Record<string, never>;

describe("the OpenAPI document", () => {
	it("is committed as the code generates it (npm run api-schema)", () => {
		expect(committed).toBe(JSON.stringify(buildOpenApi(ENDPOINTS), null, "\t") + "\n");
	});

	it("leaves response objects open, marks open enums, and describes streams", () => {
		const entry = defineEndpoint({
			name: "watch",
			method: "GET",
			path: "/api/v3/things/{id}/events",
			area: "conversations",
			access: "user",
			recentSignIn: true,
			summary: "A stream.",
			errors: ["not_found"],
			params: z.object({ id: z.string() }),
			query: z.object({ after: z.coerce.number().optional() }),
			response: z.undefined(),
			events: {
				state: z.object({ state: openEnum(["on", "off"]), inner: z.object({ n: z.number() }) }),
			},
		});
		const doc = buildOpenApi([entry]) as Json;
		const operation = doc.paths["/api/v3/things/{id}/events"]["get"] as Json;
		const schema = doc.components["schemas"]["Event_watch_state"] as Json;

		expect(JSON.stringify(doc)).not.toContain('"additionalProperties":false');
		expect(schema.properties["state"]).toMatchObject({
			type: "string",
			"x-extensible-enum": ["on", "off"],
		});
		expect(schema.properties["state"]).not.toHaveProperty("enum");
		expect(operation["x-events"]).toEqual({
			state: { $ref: "#/components/schemas/Event_watch_state" },
		});
		const ok = operation.responses["200"] as Json;
		expect(ok.description).toContain("#/components/schemas/Event_watch_state");
		expect(ok.content).toHaveProperty("text/event-stream");
		expect(Object.keys(operation.responses)).toEqual(["200", "400", "401", "404", "500", "503"]);
		expect(operation.parameters).toMatchObject([
			{ name: "id", in: "path", required: true },
			{ name: "after", in: "query", required: false },
		]);
	});
});
