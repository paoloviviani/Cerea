import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineEndpoint, type Endpoint } from "#lib/api/v3/define.ts";
import { buildOpenApi } from "#lib/api/v3/document.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import { openEnum } from "#lib/api/v3/schema.ts";

const committed = readFileSync(
	fileURLToPath(new URL("../../../../../../docs/api/openapi-v3.json", import.meta.url)),
	"utf8"
);

type Json = Record<string, never>;

/** An entry for a schema the registry does not hold yet. */
const entryWith = (extra: Partial<Endpoint>): Endpoint =>
	({
		name: "thing",
		method: "POST",
		path: "/api/v3/thing",
		area: "account",
		access: "user",
		recentSignIn: false,
		summary: "A test entry.",
		errors: [],
		response: z.object({}),
		...extra,
	}) as Endpoint;

const build = (extra: Partial<Endpoint>) => buildOpenApi([entryWith(extra)]) as Json;
const schemasOf = (doc: Json) => doc.components["schemas"] as Json;
const answer = (doc: Json) =>
	doc.paths["/api/v3/thing"]["post"]["responses"]["200"]["content"]["application/json"][
		"schema"
	] as Json;
const sent = (doc: Json) =>
	doc.paths["/api/v3/thing"]["post"]["requestBody"]["content"]["application/json"][
		"schema"
	] as Json;

/** Every object in a JSON value. */
function objects(value: unknown): Record<string, unknown>[] {
	if (!value || typeof value !== "object") return [];
	const below = Object.values(value).flatMap(objects);
	return Array.isArray(value) ? below : [value as Record<string, unknown>, ...below];
}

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

describe("what a bearer request can be refused with", () => {
	const responsesOf = (doc: Json, path: string, method: string) =>
		doc.paths[path][method]["responses"] as Json;

	it("is published on every entry that takes an app's token, with its headers", () => {
		const doc = buildOpenApi(ENDPOINTS) as Json;
		const user = ENDPOINTS.filter((entry) => entry.access === "user");
		expect(user.length).toBeGreaterThan(0);
		for (const entry of user) {
			const responses = responsesOf(doc, entry.path, entry.method.toLowerCase());
			for (const code of ["unauthenticated", "invalid_token", "reauth_required"]) {
				expect(responses["401"]["description"], entry.name).toContain(code);
			}
			expect(responses["503"]["description"], entry.name).toContain(" unavailable");
			const challenge = responses["401"]["headers"]["WWW-Authenticate"] as Json;
			expect(challenge["description"]).toContain("max_age");
			expect(responses["503"]["headers"]).toHaveProperty("Retry-After");
			// No limit is applied to a bearer request: only an endpoint's own.
			expect("429" in responses, entry.name).toBe(entry.errors.includes("rate_limited"));
		}
	});

	it("is published on the public entries too: a bad token is refused there", () => {
		const doc = buildOpenApi(ENDPOINTS) as Json;
		for (const path of ["/api/v3/discovery", "/api/v3/openapi.json"]) {
			const responses = responsesOf(doc, path, "get");
			expect(responses["401"]["description"]).toContain("invalid_token");
			expect(responses["401"]["description"]).not.toContain("unauthenticated");
			expect(responses["503"]["description"]).toContain(" unavailable");
		}
	});

	it("says a challenge's parameters may be reordered or added to", () => {
		const doc = buildOpenApi(ENDPOINTS) as Json;
		const headers = responsesOf(doc, "/api/v3/me", "get")["401"]["headers"] as Json;
		expect(headers["WWW-Authenticate"]["description"]).toContain("any order");
	});
});

describe("the OAuth endpoints", () => {
	it("are described with a form body, RFC 6749 errors and no authentication", () => {
		const doc = buildOpenApi(ENDPOINTS) as Json;
		for (const path of ["/api/v3/auth/token", "/api/v3/auth/revoke"]) {
			const operation = doc.paths[path]["post"] as Json;
			expect(operation["security"]).toEqual([]);
			expect(Object.keys(operation["requestBody"]["content"])).toEqual([
				"application/x-www-form-urlencoded",
			]);
			expect(Object.keys(operation["responses"])).toEqual(["200", "400", "429", "503"]);
			for (const status of ["400", "429", "503"]) {
				expect(operation["responses"][status]["content"]).toEqual({
					"application/json": { schema: { $ref: "#/components/schemas/OAuthError" } },
				});
			}
			expect(operation["responses"]["429"]["headers"]).toHaveProperty("Retry-After");
		}
	});

	it("publish the token request as one flat object with both grant types", () => {
		const doc = buildOpenApi(ENDPOINTS) as Json;
		const request = schemasOf(doc)["TokenRequest"] as Json;
		expect(request["type"]).toBe("object");
		expect(request).not.toHaveProperty("oneOf");
		expect(request["required"]).toEqual(["grant_type", "client_id"]);
		expect(request["properties"]["grant_type"]["enum"]).toEqual([
			"authorization_code",
			"refresh_token",
		]);
		for (const name of ["code", "redirect_uri", "code_verifier", "refresh_token"]) {
			expect(request["properties"][name]["description"]).toContain("Required for");
		}
	});
});

describe("nullable values", () => {
	it("leaves no {type: null} member anywhere, so generators keep the property", () => {
		const doc = buildOpenApi(ENDPOINTS) as Json;
		const members = objects(doc).flatMap((node) => [node["anyOf"], node["oneOf"]].flat());
		expect(members.filter((m) => (m as Json | undefined)?.["type"] === "null")).toEqual([]);

		const me = doc.paths["/api/v3/me"]["get"]["responses"]["200"] as Json;
		const body = me["content"]["application/json"]["schema"] as Json;
		const user = body["properties"]["user"] as Json;
		expect(user["type"]).toEqual(["object", "null"]);
		expect(user["required"]).toEqual(["id", "username", "name", "email", "avatarUrl"]);
		expect(user["properties"]["name"]).toEqual({ type: "string" });
		expect(user).toHaveProperty("description");
		const rate = body["properties"]["limits"]["properties"]["messagesPerMinute"] as Json;
		expect(rate["type"]).toEqual(["integer", "null"]);
		expect(rate).toHaveProperty("maximum");
		expect(rate).toHaveProperty("description");
	});

	it("widens constrained scalars, enums and constants, in requests too", () => {
		const body = z.object({
			a: z.string().max(3).nullable(),
			b: z.enum(["x"]).nullable(),
			c: z.literal("y").nullable(),
			d: z.unknown().nullable(),
		});
		const props = sent(build({ body }))["properties"] as Json;
		expect(props["a"]).toEqual({ type: ["string", "null"], maxLength: 3 });
		expect(props["b"]).toEqual({ type: ["string", "null"], enum: ["x", null] });
		expect(props["c"]).toEqual({ type: ["string", "null"], enum: ["y", null] });
		expect(props["d"]).toEqual({});
	});

	it("refuses a nullable named schema or union, saying what to write instead", () => {
		const named = z.object({ n: z.string() }).meta({ id: "NullNamed" });
		expect(() => build({ response: z.object({ a: named.nullable() }) })).toThrow(
			/thing: .*NullNamed.*optional/
		);
		const union = z.union([z.string().max(1), z.number()]);
		expect(() => build({ response: z.object({ a: union.nullable() }) })).toThrow(/optional/);
	});
});

describe("named and recursive schemas", () => {
	it("puts a schema that refers to itself in the components, not at #", () => {
		const node = z
			.object({
				get next() {
					return node.optional();
				},
			})
			.meta({ id: "SelfNode" });
		const doc = build({ response: node });
		expect(answer(doc)).toEqual({ $ref: "#/components/schemas/SelfNode" });
		expect(schemasOf(doc)["SelfNode"]["properties"]["next"]).toEqual({
			$ref: "#/components/schemas/SelfNode",
		});
	});

	it("refuses a recursive schema without a name, at the root or below", () => {
		const node = z.object({
			get next() {
				return node.optional();
			},
		});
		expect(() => build({ response: node })).toThrow(/\.meta\(\{ id \}\)/);
		expect(() => build({ response: z.object({ node }) })).toThrow(/\.meta\(\{ id \}\)/);
	});

	it("names the input form of a shared schema apart when it differs, references included", () => {
		const leaf = z.object({ n: z.string().default("x") }).meta({ id: "SharedLeaf" });
		const same = z.object({ n: z.string() }).meta({ id: "SharedSame" });
		const branch = z.object({ leaf }).meta({ id: "SharedBranch" });
		const shape = z.object({ branch, same });
		const doc = build({ body: shape, response: shape });
		const schemas = schemasOf(doc);

		expect(schemas["SharedLeaf"]["required"]).toEqual(["n"]);
		expect(schemas["SharedLeafInput"]).not.toHaveProperty("required");
		expect(schemas["SharedBranchInput"]["properties"]["leaf"]).toEqual({
			$ref: "#/components/schemas/SharedLeafInput",
		});
		expect(schemas).not.toHaveProperty("SharedSameInput");
		expect(sent(doc)["properties"]).toEqual({
			branch: { $ref: "#/components/schemas/SharedBranchInput" },
			same: { $ref: "#/components/schemas/SharedSame" },
		});
		expect(answer(doc)["properties"]["branch"]).toEqual({
			$ref: "#/components/schemas/SharedBranch",
		});
	});

	it("keeps the plain name for a schema only requests use", () => {
		const only = z.object({ n: z.string().default("x") }).meta({ id: "InputOnly" });
		const schemas = schemasOf(build({ body: z.object({ only }) }));
		expect(schemas).toHaveProperty("InputOnly");
		expect(schemas).not.toHaveProperty("InputOnlyInput");
	});
});

describe("unions", () => {
	const cat = z.object({ kind: z.literal("cat"), lives: z.number() }).meta({ id: "UnionCat" });
	const dog = z.object({ kind: z.enum(["dog", "puppy"]) }).meta({ id: "UnionDog" });

	it("publishes a discriminated union with its discriminator and mapping", () => {
		const response = z.object({ pet: z.discriminatedUnion("kind", [cat, dog]) });
		const ref = (name: string) => `#/components/schemas/${name}`;
		expect(answer(build({ response }))["properties"]["pet"]).toEqual({
			oneOf: [{ $ref: ref("UnionCat") }, { $ref: ref("UnionDog") }],
			discriminator: {
				propertyName: "kind",
				mapping: { cat: ref("UnionCat"), dog: ref("UnionDog"), puppy: ref("UnionDog") },
			},
		});
	});

	it("refuses a member of a discriminated union without a name", () => {
		const response = z.discriminatedUnion("kind", [cat, z.object({ kind: z.literal("eel") })]);
		expect(() => build({ response })).toThrow(/needs a name/);
	});

	it.each([
		["objects", z.union([z.object({ a: z.string() }), z.object({ b: z.string() })])],
		[
			"lists of objects",
			z.union([z.array(z.object({ a: z.string() })), z.array(z.object({ b: z.string() }))]),
		],
		["wrapped objects", z.union([z.object({ a: z.string() }).optional(), z.object({})])],
	])("refuses a plain union of %s, which loses fields when parsed", (_, union) => {
		const value = z.object({ value: union });
		const stream = { events: { tick: value }, response: z.undefined() };
		for (const extra of [{ response: value }, { body: value }, stream]) {
			expect(() => build(extra)).toThrow(/discriminatedUnion/);
		}
	});

	it("allows a union with one object member", () => {
		const response = z.object({ v: z.union([z.string().max(2), z.object({ a: z.string() })]) });
		expect(() => build({ response })).not.toThrow();
	});
});

describe("implied errors", () => {
	it("documents 403 forbidden_origin for every write", () => {
		for (const doc of [build({ body: z.object({}) }), build({})]) {
			const responses = doc.paths["/api/v3/thing"]["post"]["responses"] as Json;
			expect(responses["403"]["description"]).toContain("forbidden_origin");
		}
		const read = build({ method: "GET" }).paths["/api/v3/thing"]["get"]["responses"];
		expect(read).not.toHaveProperty("403");
	});
});

describe("what an app's generated client can decode of messages", () => {
	const doc = buildOpenApi(ENDPOINTS) as Json;
	const schemas = schemasOf(doc) as unknown as Record<string, unknown>;

	/** Every schema reached from these names. */
	function reached(names: string[]) {
		const found = new Set(names);
		for (const name of found) {
			for (const node of objects(schemas[name])) {
				if (typeof node.$ref === "string") found.add(node.$ref.split("/").at(-1) as string);
			}
		}
		return [...found];
	}

	// A generated decoder fails the whole answer on a union member or an enum value it lacks, and
	// neither swift-openapi-generator nor openapi-generator has a fallback both accept.
	it("holds no union, closed enum or constant anywhere in a message or an update", () => {
		for (const name of reached(["Message", "Update", "Part", "PartStart"])) {
			for (const node of objects(schemas[name])) {
				expect(
					["oneOf", "anyOf", "discriminator", "enum", "const"].filter((key) => key in node),
					name
				).toEqual([]);
			}
		}
	});

	it("requires of an update only what a kind yet to come has too", () => {
		const required = (schemas.Update as { required: string[] }).required;
		expect(required).toEqual(["type", "id", "afterPart"]);
		expect((schemas.Part as { required: string[] }).required).toEqual([
			"type",
			"id",
			"text",
			"complete",
		]);
	});
});

describe("a query parameter that is a list", () => {
	it("is described as sent once per value", () => {
		const doc = build({
			method: "GET",
			query: z.object({ path: z.array(z.string()).optional(), one: z.string().optional() }),
		});
		const [path, one] = doc.paths["/api/v3/thing"]["get"]["parameters"] as unknown as object[];
		expect(path).toMatchObject({
			style: "form",
			explode: true,
			schema: { type: "array", items: { type: "string" } },
		});
		expect(one).not.toHaveProperty("explode");
	});
});
