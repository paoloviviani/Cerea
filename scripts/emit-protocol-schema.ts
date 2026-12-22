/**
 * Emits the machine protocol's JSON Schema (draft 2020-12) from the zod schemas in
 * `src/lib/types/machineProtocol.ts` and `machineOps.ts` (ADR 0165, Decision 4) into
 * `agent/protocol-schema/protocol.schema.json`. The file is committed; CI regenerates it and
 * fails on a difference. galopin's conformance test (`agent/protocol_schema_test.go`) checks
 * every shared fixture against it and compares its Go structs' fields with it.
 *
 *   npm run protocol-schema
 *
 * The file is one document: `$defs` holds every named shape (a domain type such as `Session`,
 * a frame such as `HelloFrame`, and `op.<name>.req` / `op.<name>.res` for each op's `args`
 * and `result`), sorted by name.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { protocolRegistry } from "../src/lib/types/machineProtocol";
import { OP_SCHEMAS } from "../src/lib/types/machineOps";

const OUT = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../agent/protocol-schema/protocol.schema.json"
);

type Json = { [key: string]: unknown };

function emit(schema: z.ZodType): Json {
	return z.toJSONSchema(schema, {
		target: "draft-2020-12",
		// What a receiver may be sent: unknown fields are not an error, and an optional field
		// is not required.
		io: "input",
		metadata: protocolRegistry,
	}) as Json;
}

/** The named shapes: everything in the registry, and each op's two schemas. */
const named = new Map<string, z.ZodType>();
for (const [op, { req, res }] of Object.entries(OP_SCHEMAS)) {
	named.set(`op.${op}.req`, req);
	named.set(`op.${op}.res`, res);
}

const defs: Record<string, unknown> = {};
function take(id: string, schema: z.ZodType): void {
	const out = emit(schema);
	const nested = (out.$defs ?? {}) as Record<string, unknown>;
	for (const [key, value] of Object.entries(nested)) defs[key] = value;
	// A registered schema comes out as a `$ref` to its own entry; an op's is inlined.
	const body = { ...out };
	delete body.$schema;
	delete body.$defs;
	if (typeof body.$ref === "string" && body.$ref === `#/$defs/${id}`) return;
	defs[id] = body;
}
for (const [id, schema] of named) take(id, schema);
// Every registered shape, by the id it was registered with.
const registered = z.toJSONSchema(protocolRegistry, {
	target: "draft-2020-12",
	io: "input",
	uri: (id) => `#/$defs/${id}`,
}) as { schemas: Record<string, Json> };
for (const [id, schema] of Object.entries(registered.schemas)) {
	const body = { ...schema };
	delete body.$schema;
	delete body.$id;
	defs[id] = body;
}

const sorted = Object.fromEntries(Object.entries(defs).sort(([a], [b]) => (a < b ? -1 : 1)));
const document = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	title: "Cerea machine protocol",
	description:
		"Generated from src/lib/types/machineProtocol.ts and machineOps.ts by `npm run protocol-schema`. Do not edit.",
	$defs: sorted,
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(document, null, "\t") + "\n");
console.log(`${Object.keys(sorted).length} shapes -> ${OUT}`);
