/**
 * The OpenAPI 3.1 document, built from the entries (ADR 0169, section 2). `npm run api-schema`
 * writes it to `docs/api/openapi-v3.json`, and `GET /api/v3/openapi.json` serves the same build.
 *
 * Response objects do not forbid extra properties, because clients must ignore fields they do not
 * know. OpenAPI cannot describe the events inside a stream, so their schemas sit in
 * `components.schemas`, named by `x-events` and the response's description.
 */
import { z } from "zod";
import type { Endpoint } from "./define.ts";
import { ERROR_CODES, problemSchema, PROBLEM_CONTENT_TYPE, type ErrorCode } from "./problem.ts";
import { API_REVISION, API_STATUS } from "./version.ts";

type Json = { [key: string]: unknown };

/** JSON Schema of a zod schema. Named sub-schemas (`$defs`) are moved into `components`. */
function jsonSchema(schema: z.ZodType, io: "input" | "output", components: Json): Json {
	const out = z.toJSONSchema(schema, {
		target: "draft-2020-12",
		io,
		override:
			io === "output"
				? ({ jsonSchema: node }) => {
						if (node.additionalProperties === false) delete node.additionalProperties;
					}
				: undefined,
	}) as Json;
	const { $defs, ...body } = out;
	delete body.$schema;
	const rewrite = (value: unknown): Json =>
		JSON.parse(JSON.stringify(value).replaceAll('"#/$defs/', '"#/components/schemas/'));
	for (const [name, definition] of Object.entries(($defs ?? {}) as Json)) {
		const next = rewrite(definition);
		if (name in components && JSON.stringify(components[name]) !== JSON.stringify(next)) {
			throw new Error(`Two different schemas are named ${name}.`);
		}
		components[name] = next;
	}
	return rewrite(body);
}

function parameters(entry: Endpoint, components: Json): Json[] {
	const list: Json[] = [];
	for (const [location, schema] of [
		["path", entry.params],
		["query", entry.query],
	] as const) {
		if (!schema) continue;
		const object = jsonSchema(schema, "input", components);
		const required = new Set((object.required as string[] | undefined) ?? []);
		for (const [name, property] of Object.entries((object.properties ?? {}) as Json)) {
			list.push({
				name,
				in: location,
				required: location === "path" || required.has(name),
				schema: property,
			});
		}
	}
	return list;
}

/** Every code an operation can answer: its own, and those its access and input imply. */
function errorCodes(entry: Endpoint): ErrorCode[] {
	const codes = new Set<ErrorCode>(entry.errors);
	if (entry.access === "user") codes.add("unauthenticated");
	if (entry.recentSignIn) codes.add("reauth_required");
	if (entry.params || entry.query || entry.body) codes.add("invalid_request");
	if (entry.body) codes.add("unsupported_media_type").add("body_too_large");
	codes.add("internal").add("gateway_unavailable");
	return [...codes];
}

function errorResponses(entry: Endpoint): Json {
	const byStatus = new Map<number, ErrorCode[]>();
	for (const code of errorCodes(entry)) {
		const { status } = ERROR_CODES[code];
		byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
	}
	return Object.fromEntries(
		[...byStatus]
			.sort(([a], [b]) => a - b)
			.map(([status, codes]) => [
				String(status),
				{
					description: `Codes: ${codes.join(", ")}.`,
					...(status === 429 || status === 503
						? { headers: { "Retry-After": { schema: { type: "integer" } } } }
						: {}),
					content: {
						[PROBLEM_CONTENT_TYPE]: { schema: { $ref: "#/components/schemas/Problem" } },
					},
				},
			])
	);
}

function operation(entry: Endpoint, components: Json): Json {
	const status = entry.status ?? 200;
	const success: Json = { description: "Success." };
	let events: Json | undefined;
	if (entry.events) {
		events = {};
		const lines: string[] = [];
		for (const [kind, schema] of Object.entries(entry.events)) {
			const name = `Event_${entry.name}_${kind}`.replace(/[^A-Za-z0-9_.-]/g, "_");
			components[name] = jsonSchema(schema, "output", components);
			events[kind] = { $ref: `#/components/schemas/${name}` };
			lines.push(`- \`${kind}\`: \`#/components/schemas/${name}\``);
		}
		success.description = `A stream of server-sent events. Event kinds and their data (ignore kinds you do not know):\n\n${lines.join("\n")}`;
		success.content = { "text/event-stream": { schema: { type: "string" } } };
	} else if (status !== 204) {
		success.content = {
			"application/json": { schema: jsonSchema(entry.response, "output", components) },
		};
	}

	const params = parameters(entry, components);
	return {
		operationId: entry.name,
		summary: entry.summary,
		tags: [entry.area],
		security: entry.access === "public" ? [] : [{ appToken: [] }],
		"x-recent-sign-in": entry.recentSignIn,
		...(events ? { "x-events": events } : {}),
		...(params.length ? { parameters: params } : {}),
		...(entry.body
			? {
					requestBody: {
						required: true,
						content: {
							"application/json": { schema: jsonSchema(entry.body, "input", components) },
						},
					},
				}
			: {}),
		responses: { [String(status)]: success, ...errorResponses(entry) },
	};
}

const sorted = (object: Json): Json =>
	Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)));

export function buildOpenApi(endpoints: readonly Endpoint[]): Json {
	const components: Json = {};
	components.Problem = jsonSchema(problemSchema, "output", components);
	const paths: Record<string, Json> = {};
	for (const entry of endpoints) {
		(paths[entry.path] ??= {})[entry.method.toLowerCase()] = operation(entry, components);
	}
	return {
		openapi: "3.1.0",
		info: {
			title: "Cerea API",
			version: `3.0.${API_REVISION}`,
			license: { name: "Apache-2.0", identifier: "Apache-2.0" },
			description: `The public API of a Cerea server (status: ${API_STATUS}). Clients ignore fields and event kinds they do not know, and treat an unknown error code by its HTTP status.`,
			"x-status": API_STATUS,
			"x-revision": API_REVISION,
		},
		// Relative to where the document is served (`/api/v3/openapi.json`): the server's own address.
		servers: [{ url: "../../" }],
		paths: sorted(paths),
		components: {
			securitySchemes: {
				appToken: { type: "http", scheme: "bearer", description: "An app sign-in's token." },
			},
			schemas: sorted(components),
		},
	};
}
