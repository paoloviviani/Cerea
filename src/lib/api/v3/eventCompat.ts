/**
 * Compatibility of a stream's events between two OpenAPI documents (ADR 0169, section 2): oasdiff
 * does not see them as part of a response. Also the rule for the contract's revision.
 */
type Schema = { [key: string]: unknown };

export interface ApiDocument {
	info?: { "x-status"?: string; "x-revision"?: number };
	paths?: Record<string, Record<string, unknown>>;
	components?: { schemas?: Record<string, unknown> };
}

interface Docs {
	released: ApiDocument;
	current: ApiDocument;
	seen: Set<string>;
}

function resolve(doc: ApiDocument, schema: Schema): Schema {
	const ref = schema.$ref;
	if (typeof ref !== "string") return schema;
	return (doc.components?.schemas?.[ref.replace("#/components/schemas/", "")] ?? {}) as Schema;
}

const typesOf = (schema: Schema) => [schema.type ?? []].flat().map(String).sort().join("|");

const valuesOf = (schema: Schema): unknown[] | undefined =>
	(schema.enum ??
		schema["x-extensible-enum"] ??
		("const" in schema ? [schema.const] : undefined)) as unknown[] | undefined;

function compare(docs: Docs, before: Schema, after: Schema, at: string): string[] {
	if (before.$ref || after.$ref) {
		const key = `${String(before.$ref)} ${String(after.$ref)}`;
		if (docs.seen.has(key)) return [];
		docs.seen = new Set([...docs.seen, key]);
		return compare(docs, resolve(docs.released, before), resolve(docs.current, after), at);
	}
	const found: string[] = [];
	if (typesOf(before) !== typesOf(after)) {
		return [`${at}: changed type (${typesOf(before) || "any"} to ${typesOf(after) || "any"})`];
	}

	const was = valuesOf(before);
	const is = valuesOf(after);
	const open = "x-extensible-enum" in before;
	if (was && is) {
		if (was.some((value) => !is.includes(value))) found.push(`${at}: narrowed enum`);
		if (!open && is.some((value) => !was.includes(value))) found.push(`${at}: widened closed enum`);
	} else if (is) {
		found.push(`${at}: narrowed enum`);
	} else if (was && !open) {
		found.push(`${at}: widened closed enum`);
	}

	for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
		const a = (before[keyword] ?? []) as Schema[];
		const b = (after[keyword] ?? []) as Schema[];
		// Each old alternative must still be there in a compatible form, and there are no new ones.
		const lost = a.some((x) => !b.some((y) => compare(docs, x, y, at).length === 0));
		if (lost || b.length > a.length) found.push(`${at}: changed type (${keyword})`);
	}

	const oldProps = (before.properties ?? {}) as Record<string, Schema>;
	const newProps = (after.properties ?? {}) as Record<string, Schema>;
	const oldRequired = (before.required ?? []) as string[];
	const newRequired = (after.required ?? []) as string[];
	for (const [name, property] of Object.entries(oldProps)) {
		if (!(name in newProps)) found.push(`${at}.${name}: removed field`);
		else {
			found.push(...compare(docs, property, newProps[name], `${at}.${name}`));
			if (oldRequired.includes(name) && !newRequired.includes(name)) {
				found.push(`${at}.${name}: no longer always sent`);
			}
		}
	}
	// A stream recorded from the release must still parse, so nothing may become required.
	for (const name of newRequired) {
		if (!oldRequired.includes(name)) found.push(`${at}.${name}: newly required`);
	}

	for (const keyword of ["items", "additionalProperties"] as const) {
		const a = before[keyword];
		const b = after[keyword];
		if (a && typeof a === "object" && b && typeof b === "object") {
			found.push(...compare(docs, a as Schema, b as Schema, `${at}[]`));
		} else if (a && typeof a === "object") {
			found.push(`${at}[]: changed type`);
		}
	}
	return found;
}

/** The changes to stream events that would break a client of `released`. */
export function breakingEventChanges(released: ApiDocument, current: ApiDocument): string[] {
	const found: string[] = [];
	for (const [path, methods] of Object.entries(released.paths ?? {})) {
		for (const [method, operation] of Object.entries(methods)) {
			const before = (operation as Schema)["x-events"] as Record<string, Schema> | undefined;
			if (!before) continue;
			const after = ((current.paths?.[path]?.[method] as Schema | undefined)?.["x-events"] ??
				{}) as Record<string, Schema>;
			for (const [kind, schema] of Object.entries(before)) {
				const at = `${method.toUpperCase()} ${path} event ${kind}`;
				if (!(kind in after)) found.push(`${at}: removed kind`);
				else
					found.push(...compare({ released, current, seen: new Set() }, schema, after[kind], at));
			}
		}
	}
	return found;
}

/** Whether breaking changes must fail the build: once either document says `stable`. */
export function breakingMustFail(released: ApiDocument, current: ApiDocument): boolean {
	return [released, current].some((doc) => doc.info?.["x-status"] === "stable");
}

/** A contract that differs from the released one needs a higher revision. Null when it is fine. */
export function revisionProblem(released: ApiDocument, current: ApiDocument): string | null {
	const shape = (doc: ApiDocument) => JSON.stringify([doc.paths, doc.components]);
	const before = released.info?.["x-revision"] ?? 0;
	const after = current.info?.["x-revision"] ?? 0;
	if (shape(released) === shape(current) || after > before) return null;
	return `The contract changed since the last release: set API_REVISION above ${before} in src/lib/api/v3/version.ts and run npm run api-schema.`;
}
