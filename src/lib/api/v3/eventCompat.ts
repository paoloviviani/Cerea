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
	seen: Seen;
}

/**
 * What is known about pairs of schemas, whatever place they are met at. Without it, schemas that
 * refer to each other are compared once per path through them, which grows exponentially.
 */
interface Seen {
	/** Compatible, or being compared further up and assumed so; `trail` is the order they came in. */
	held: Pairs<true>;
	trail: Array<readonly [Schema, Schema]>;
	/** Findings of incompatible pairs, without the place. */
	broken: Pairs<string[]>;
}

type Pairs<T> = Map<Schema, Map<Schema, T>>;

function put<T>(pairs: Pairs<T>, a: Schema, b: Schema, value: T): void {
	const inner = pairs.get(a) ?? new Map<Schema, T>();
	pairs.set(a, inner.set(b, value));
}

function resolve(doc: ApiDocument, schema: Schema): Schema {
	let found = schema;
	// A component may only name another; the bound stops two that name each other.
	for (let hops = 0; typeof found.$ref === "string" && hops < 32; hops++) {
		const name = found.$ref.replace("#/components/schemas/", "");
		found = (doc.components?.schemas?.[name] ?? {}) as Schema;
	}
	return found;
}

const typesOf = (schema: Schema) => [schema.type ?? []].flat().map(String).sort().join("|");

const valuesOf = (schema: Schema): unknown[] | undefined =>
	(schema.enum ??
		schema["x-extensible-enum"] ??
		("const" in schema ? [schema.const] : undefined)) as unknown[] | undefined;

/** The properties an object always sends with one fixed value: what tells union members apart. */
function constantsOf(doc: ApiDocument, schema: Schema): Map<string, unknown> {
	const found = new Map<string, unknown>();
	if ("const" in schema) found.set("", schema.const);
	const properties = (schema.properties ?? {}) as Record<string, Schema>;
	for (const name of (schema.required ?? []) as string[]) {
		const property = properties[name] && resolve(doc, properties[name]);
		if (property && "const" in property) found.set(name, property.const);
	}
	return found;
}

/**
 * The members of the new union that could stand for `x`, the likely one first: the same component,
 * or the same fixed values. One with another value for a fixed field cannot, and is left out.
 */
function candidates(docs: Docs, x: Schema, members: Schema[]): Schema[] {
	const was = constantsOf(docs.released, resolve(docs.released, x));
	const likely: Schema[] = [];
	const others: Schema[] = [];
	for (const y of members) {
		const is = constantsOf(docs.current, resolve(docs.current, y));
		const shared = [...was.keys()].filter((name) => is.has(name));
		if (shared.some((name) => was.get(name) !== is.get(name))) continue;
		const named = typeof x.$ref === "string" && x.$ref === y.$ref;
		(named || shared.length > 0 ? likely : others).push(y);
	}
	return [...likely, ...others];
}

/**
 * A pair met again is taken as compatible: that is how recursive schemas end. When a pair turns
 * out incompatible, everything concluded since it was assumed is forgotten.
 */
function compare(docs: Docs, beforeRef: Schema, afterRef: Schema, at: string): string[] {
	const before = resolve(docs.released, beforeRef);
	const after = resolve(docs.current, afterRef);
	const { held, trail, broken } = docs.seen;
	if (held.get(before)?.has(after)) return [];
	const known = broken.get(before)?.get(after);
	if (known) return known.map((finding) => at + finding);

	const mark = trail.length;
	put(held, before, after, true);
	trail.push([before, after]);
	const found = differences(docs, before, after, at);
	if (found.length > 0) {
		for (const [a, b] of trail.splice(mark)) held.get(a)?.delete(b);
		put(
			broken,
			before,
			after,
			found.map((finding) => finding.slice(at.length))
		);
	}
	return found;
}

/** What differs between two resolved schemas; every finding starts with `at`. */
function differences(docs: Docs, before: Schema, after: Schema, at: string): string[] {
	const sub = (a: Schema, b: Schema, where: string) => compare(docs, a, b, where);

	const found: string[] = [];
	if (typesOf(before) !== typesOf(after)) {
		return [`${at}: changed type (${typesOf(before) || "any"} to ${typesOf(after) || "any"})`];
	}

	// A client decodes by the format, a date or an id for instance.
	if (before.format !== undefined && before.format !== after.format) {
		found.push(`${at}: changed format`);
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
		const lost = a.some((x) => !candidates(docs, x, b).some((y) => sub(x, y, at).length === 0));
		if (lost || b.length > a.length) found.push(`${at}: changed type (${keyword})`);
	}

	const oldProps = (before.properties ?? {}) as Record<string, Schema>;
	const newProps = (after.properties ?? {}) as Record<string, Schema>;
	const oldRequired = (before.required ?? []) as string[];
	const newRequired = (after.required ?? []) as string[];
	for (const [name, property] of Object.entries(oldProps)) {
		if (!(name in newProps)) found.push(`${at}.${name}: removed field`);
		else {
			found.push(...sub(property, newProps[name], `${at}.${name}`));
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
			found.push(...sub(a as Schema, b as Schema, `${at}[]`));
		} else if (a && typeof a === "object") {
			found.push(`${at}[]: changed type`);
		}
	}
	return found;
}

/** The changes to stream events that would break a client of `released`. */
export function breakingEventChanges(released: ApiDocument, current: ApiDocument): string[] {
	const found: string[] = [];
	const docs: Docs = {
		released,
		current,
		seen: { held: new Map(), trail: [], broken: new Map() },
	};
	for (const [path, methods] of Object.entries(released.paths ?? {})) {
		for (const [method, operation] of Object.entries(methods)) {
			const before = (operation as Schema)["x-events"] as Record<string, Schema> | undefined;
			if (!before) continue;
			const after = ((current.paths?.[path]?.[method] as Schema | undefined)?.["x-events"] ??
				{}) as Record<string, Schema>;
			for (const [kind, schema] of Object.entries(before)) {
				const at = `${method.toUpperCase()} ${path} event ${kind}`;
				if (!(kind in after)) found.push(`${at}: removed kind`);
				else found.push(...compare(docs, schema, after[kind], at));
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
