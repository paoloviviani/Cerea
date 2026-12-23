/**
 * The OpenAPI 3.1 document, built from the entries (ADR 0169, section 2). `npm run api-schema`
 * writes it to `docs/api/openapi-v3.json`, and `GET /api/v3/openapi.json` serves the same build.
 *
 * Response objects do not forbid extra properties, because clients must ignore fields they do not
 * know. OpenAPI cannot describe the events inside a stream, so their schemas sit in
 * `components.schemas`, named by `x-events` and the response's description.
 */
import { z } from "zod";
import { oauthErrorSchema } from "./auth.ts";
import { isList, type Endpoint } from "./define.ts";
import { ERROR_CODES, problemSchema, PROBLEM_CONTENT_TYPE, type ErrorCode } from "./problem.ts";
import { API_REVISION, API_STATUS } from "./version.ts";

type Json = { [key: string]: unknown };

const REF_PREFIX = "#/components/schemas/";

/** Calls `visit` on every object in a JSON value, the deepest first. */
function walk(value: unknown, visit: (node: Json) => void): void {
	if (!value || typeof value !== "object") return;
	for (const child of Object.values(value)) walk(child, visit);
	if (!Array.isArray(value)) visit(value as Json);
}

/**
 * Apple's swift-openapi-generator drops a property written `anyOf: [X, {type: "null"}]`, which is
 * how zod writes a nullable object or constrained scalar. An inline `X` becomes
 * `type: [T, "null"]`. A `$ref` has no type to widen, so it is refused.
 */
function collapseNullable(node: Json): void {
	const members = node.anyOf as Json[] | undefined;
	if (!Array.isArray(members) || !members.some((member) => member.type === "null")) return;
	const rest = members.filter((member) => member.type !== "null");
	const [only] = rest;
	if (rest.length === 1 && only.$ref) {
		throw new Error(
			`A named schema cannot be nullable (${String(only.$ref)}): make the field optional instead.`
		);
	}
	// `z.unknown().nullable()`: the empty schema already allows null.
	const anything = rest.length === 1 && Object.keys(only).length === 0;
	if (rest.length !== 1 || (!anything && !only.type)) {
		throw new Error("A union cannot be nullable: make the field optional instead.");
	}
	delete node.anyOf;
	if (anything) return;
	Object.assign(node, { ...only, ...node });
	node.type = [...new Set([only.type, "null"].flat())];
	if ("const" in node) {
		node.enum = [node.const];
		delete node.const;
	}
	if (Array.isArray(node.enum)) node.enum = [...node.enum, null];
}

/** Whether a value of this schema has fields that parsing can strip. */
function holdsFields(schema: z.core.$ZodType, seen = new Set<z.core.$ZodType>()): boolean {
	if (seen.has(schema)) return false;
	seen.add(schema);
	const def = (schema as z.core.$ZodTypes)._zod.def;
	switch (def.type) {
		case "object":
		case "record":
		case "intersection":
		case "tuple":
		case "map":
			return true;
		case "array":
			return holdsFields(def.element, seen);
		case "optional":
		case "nonoptional":
		case "nullable":
		case "default":
		case "prefault":
		case "readonly":
		case "catch":
			return holdsFields(def.innerType, seen);
		case "lazy":
			return holdsFields(def.getter(), seen);
		case "pipe":
			return holdsFields(def.in, seen) || holdsFields(def.out, seen);
		case "union":
			return def.options.some((option) => holdsFields(option, seen));
		default:
			return false;
	}
}

/**
 * A discriminated union is published as `oneOf` of named members with a `discriminator`, which
 * generated clients decode by. A plain union of objects is refused: parsing a response takes the
 * first member that matches and drops the fields only a later one names.
 */
function describeUnion(zodSchema: z.core.$ZodType, node: Json): void {
	const def = (zodSchema as z.core.$ZodTypes)._zod.def;
	if (def.type !== "union") return;
	const { discriminator } = def as { discriminator?: string };
	if (!discriminator) {
		if (def.options.filter((option) => holdsFields(option)).length > 1) {
			throw new Error("A union of objects must be a z.discriminatedUnion.");
		}
		return;
	}
	const members = node.oneOf as Json[] | undefined;
	if (!members) return;
	const mapping: Record<string, string> = {};
	def.options.forEach((option, index) => {
		const ref = members[index].$ref;
		if (typeof ref !== "string") {
			throw new Error(
				`Every member of the union on "${discriminator}" needs a name: add .meta({ id }).`
			);
		}
		for (const value of option._zod.propValues?.[discriminator] ?? []) {
			if (typeof value !== "string") {
				throw new Error(`The values of "${discriminator}" must be strings.`);
			}
			mapping[value] = ref;
		}
	});
	node.discriminator = { propertyName: discriminator, mapping };
}

interface Schemas {
	/** `components.schemas`: the output forms. */
	components: Json;
	/** Named schemas in their input form, merged into the components at the end. */
	inputs: Json;
	/** The inline input schemas in the paths, whose references may have to follow a rename. */
	inputNodes: Json[];
}

function addDefinition(target: Json, name: string, definition: unknown): void {
	if (name in target && JSON.stringify(target[name]) !== JSON.stringify(definition)) {
		throw new Error(`Two different schemas are named ${name}.`);
	}
	target[name] = definition;
}

/** JSON Schema of a zod schema. Named sub-schemas (`$defs`) are moved into `components`. */
function jsonSchema(schema: z.ZodType, io: "input" | "output", schemas: Schemas): Json {
	const out = z.toJSONSchema(schema, {
		target: "draft-2020-12",
		io,
		override: ({ zodSchema, jsonSchema: node }) => {
			if (io === "output" && node.additionalProperties === false) delete node.additionalProperties;
			describeUnion(zodSchema, node as Json);
		},
	}) as Json;
	delete out.$schema;
	const text = JSON.stringify(out);
	// zod names an unnamed recursive schema `#` or `__schema0`, which changes with its neighbours.
	if (/"\$ref":"#(\/\$defs\/__schema\d+)?"/.test(text)) {
		throw new Error("A recursive schema needs a name: add .meta({ id }).");
	}
	const { $defs, ...body } = JSON.parse(text.replaceAll('"#/$defs/', `"${REF_PREFIX}`)) as Json;
	walk([body, $defs], collapseNullable);
	const target = io === "output" ? schemas.components : schemas.inputs;
	for (const [name, definition] of Object.entries(($defs ?? {}) as Json)) {
		addDefinition(target, name, definition);
	}
	if (io === "input") schemas.inputNodes.push(body);
	return body;
}

/**
 * Adds the input forms to the components. One that differs from the output form of the same name
 * (defaults are required on output only, for instance) becomes `<name>Input`.
 */
function mergeInputs({ components, inputs, inputNodes }: Schemas): void {
	const renamed = new Map<string, string>();
	const rename = (value: unknown) =>
		walk(value, (node) => {
			for (const [key, child] of Object.entries(node)) {
				const next = typeof child === "string" ? renamed.get(child) : undefined;
				if (next) node[key] = next;
			}
		});
	const renamedCopy = (value: unknown) => {
		const copy = structuredClone(value);
		rename(copy);
		return JSON.stringify(copy);
	};

	// A rename changes the schemas that refer to it, so go on until nothing changes.
	let again = true;
	while (again) {
		again = false;
		for (const [name, definition] of Object.entries(inputs)) {
			if (renamed.has(REF_PREFIX + name) || !(name in components)) continue;
			if (renamedCopy(definition) === JSON.stringify(components[name])) continue;
			if (`${name}Input` in components || `${name}Input` in inputs) {
				throw new Error(`Two different schemas are named ${name}Input.`);
			}
			renamed.set(REF_PREFIX + name, `${REF_PREFIX}${name}Input`);
			again = true;
		}
	}
	for (const [name, definition] of Object.entries(inputs)) {
		rename(definition);
		components[renamed.has(REF_PREFIX + name) ? `${name}Input` : name] = definition;
	}
	for (const node of inputNodes) rename(node);
}

function parameters(entry: Endpoint, schemas: Schemas): Json[] {
	const list: Json[] = [];
	for (const [location, schema] of [
		["path", entry.params],
		["query", entry.query],
	] as const) {
		if (!schema) continue;
		let object = jsonSchema(schema, "input", schemas);
		if (typeof object.$ref === "string") {
			object = schemas.inputs[object.$ref.slice(REF_PREFIX.length)] as Json;
		}
		const required = new Set((object.required as string[] | undefined) ?? []);
		for (const [name, property] of Object.entries((object.properties ?? {}) as Json)) {
			const parameter = {
				name,
				in: location,
				required: location === "path" || required.has(name),
				// Sent once per value, which is the default for a query but not to be relied on.
				...(location === "query" && isList(entry.query?.shape[name] as z.ZodType)
					? { style: "form", explode: true }
					: {}),
				schema: property,
			};
			schemas.inputNodes.push(parameter);
			list.push(parameter);
		}
	}
	return list;
}

/** Every code an operation can answer: its own, and those its access and input imply. */
function errorCodes(entry: Endpoint): ErrorCode[] {
	const codes = new Set<ErrorCode>(entry.errors);
	if (entry.access === "user") {
		// A web session, or an app's token: the request hook refuses that one before the route.
		codes.add("unauthenticated").add("invalid_token").add("reauth_required").add("unavailable");
	}
	// The hook checks a token sent to a public address too.
	if (entry.access === "public") {
		codes.add("invalid_token").add("reauth_required").add("unavailable");
	}
	if (entry.recentSignIn) codes.add("reauth_required");
	if (entry.params || entry.query || entry.body) codes.add("invalid_request");
	if (entry.body) {
		// The request hook refuses a form-typed POST from another origin before the route sees it.
		codes.add("unsupported_media_type").add("body_too_large").add("forbidden_origin");
	}
	codes.add("internal").add("gateway_unavailable");
	return [...codes];
}

const RETRY_AFTER = {
	"Retry-After": { description: "Seconds to wait.", schema: { type: "integer" } },
};

const CHALLENGE = {
	"WWW-Authenticate": {
		description: [
			'`Bearer`; `Bearer error="invalid_token"`; or, for `reauth_required`,',
			'`Bearer error="insufficient_user_authentication", max_age="<seconds>"`: the app signs in',
			"again with that `max_age`. It is 0 when the server lost its access to the user's account.",
			"Parameters may come in any order, and others may be added.",
		].join(" "),
		schema: { type: "string" },
	},
};

function headersFor(status: number): Json {
	if (status === 401) return { headers: CHALLENGE };
	return status === 429 || status === 503 ? { headers: RETRY_AFTER } : {};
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
					...headersFor(status),
					content: {
						[PROBLEM_CONTENT_TYPE]: { schema: { $ref: "#/components/schemas/Problem" } },
					},
				},
			])
	);
}

/** The errors of an OAuth endpoint: a request it cannot grant, its rate limits, and a failure. */
function oauthErrorResponses(schemas: Schemas): Json {
	const content = {
		"application/json": { schema: jsonSchema(oauthErrorSchema, "output", schemas) },
	};
	return {
		"400": { description: "Refused (RFC 6749 section 5.2).", content },
		"429": { description: "Too many requests.", ...headersFor(429), content },
		"503": {
			description: "`temporarily_unavailable`: send the same request again after `Retry-After`.",
			...headersFor(503),
			content,
		},
	};
}

const BYTES = { type: "string", format: "binary" };

const PREFER = {
	name: "Prefer",
	in: "header",
	required: false,
	description:
		"`return=minimal` (RFC 7240) asks for no body: the change is made and answered 204, without the wait for the answer to be built.",
	schema: { type: "string" },
};

const MINIMAL = {
	description: "Success, with no body: the request said `Prefer: return=minimal`.",
	headers: {
		"Preference-Applied": { description: "`return=minimal`.", schema: { type: "string" } },
	},
};

const headerObjects = (headers: Readonly<Record<string, string>>): Json =>
	Object.fromEntries(
		Object.entries(headers).map(([name, description]) => [
			name,
			{ description, schema: { type: "string" } },
		])
	);

/** The success answers of a `raw` entry: bytes or nothing, and their headers. */
function rawResponses(status: number, raw: NonNullable<Endpoint["raw"]>): Json {
	const answer = (description: string, body: boolean): Json => ({
		description,
		...(raw.responseHeaders ? { headers: headerObjects(raw.responseHeaders) } : {}),
		...(body && raw.responseType ? { content: { [raw.responseType]: { schema: BYTES } } } : {}),
	});
	return Object.fromEntries([
		[String(status), answer("Success.", true)],
		...Object.entries(raw.alsoStatuses ?? {}).map(([code, description]) => [
			code,
			answer(description, code.startsWith("2")),
		]),
	]);
}

function bodyMediaType(entry: Endpoint): string {
	if (entry.oauth) return "application/x-www-form-urlencoded";
	return entry.bodyType === "multipart" ? "multipart/form-data" : "application/json";
}

function operation(entry: Endpoint, schemas: Schemas): Json {
	const status = entry.status ?? 200;
	const success: Json = { description: "Success." };
	let events: Json | undefined;
	if (entry.events) {
		events = {};
		const lines: string[] = [];
		for (const [kind, schema] of Object.entries(entry.events)) {
			const name = `Event_${entry.name}_${kind}`.replace(/[^A-Za-z0-9_.-]/g, "_");
			addDefinition(schemas.components, name, jsonSchema(schema, "output", schemas));
			events[kind] = { $ref: `#/components/schemas/${name}` };
			lines.push(`- \`${kind}\`: \`#/components/schemas/${name}\``);
		}
		success.description = `A stream of server-sent events. Event kinds and their data (ignore kinds you do not know):\n\n${lines.join("\n")}`;
		success.content = { "text/event-stream": { schema: { type: "string" } } };
	} else if (status !== 204 && !entry.raw) {
		success.content = {
			"application/json": { schema: jsonSchema(entry.response, "output", schemas) },
		};
	}

	const params = [
		...parameters(entry, schemas),
		...Object.entries(entry.raw?.requestHeaders ?? {}).map(([name, header]) => ({
			name,
			in: "header",
			required: header.required ?? false,
			description: header.description,
			schema: { type: "string" },
		})),
		...(entry.preferMinimal ? [PREFER] : []),
	];
	return {
		operationId: entry.name,
		summary: entry.summary,
		...(entry.raw?.description ? { description: entry.raw.description } : {}),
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
							[bodyMediaType(entry)]: {
								schema: jsonSchema(entry.body, "input", schemas),
							},
						},
					},
				}
			: {}),
		...(entry.raw?.requestType
			? {
					requestBody: {
						required: true,
						content: { [entry.raw.requestType]: { schema: BYTES } },
					},
				}
			: {}),
		responses: {
			...(entry.raw ? rawResponses(status, entry.raw) : { [String(status)]: success }),
			...(entry.preferMinimal ? { "204": MINIMAL } : {}),
			...(entry.oauth ? oauthErrorResponses(schemas) : errorResponses(entry)),
		},
	};
}

const sorted = (object: Json): Json =>
	Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)));

export function buildOpenApi(endpoints: readonly Endpoint[]): Json {
	const schemas: Schemas = { components: {}, inputs: {}, inputNodes: [] };
	const { components } = schemas;
	components.Problem = jsonSchema(problemSchema, "output", schemas);
	const paths: Record<string, Json> = {};
	for (const entry of endpoints) {
		try {
			(paths[entry.path] ??= {})[entry.method.toLowerCase()] = operation(entry, schemas);
		} catch (thrown) {
			throw new Error(`${entry.name}: ${(thrown as Error).message}`, { cause: thrown });
		}
	}
	mergeInputs(schemas);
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
