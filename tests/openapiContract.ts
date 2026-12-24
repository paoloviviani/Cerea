/** Holding what an app is answered against an OpenAPI document of the public API. */

export interface Schema {
	$ref?: string;
	type?: string | string[];
	enum?: unknown[];
	anyOf?: Schema[];
	oneOf?: Schema[];
	properties?: Record<string, Schema>;
	required?: string[];
	additionalProperties?: Schema | boolean;
	items?: Schema;
}

export interface OpenApi {
	paths: Record<
		string,
		Record<string, { responses: Record<string, { content?: Record<string, { schema: Schema }> }> }>
	>;
	components?: { schemas?: Record<string, Schema> };
}

/** What `value` gets wrong of `schema`: types, required and unknown fields, and what is inside. */
export function faults(value: unknown, schema: Schema, document: OpenApi, at: string): string[] {
	if (schema.$ref) {
		const name = schema.$ref.split("/").at(-1) ?? "";
		const found = document.components?.schemas?.[name];
		return found ? faults(value, found, document, at) : [`${at}: unknown ${schema.$ref}`];
	}
	const either = schema.anyOf ?? schema.oneOf;
	if (either) {
		return either.some((one) => faults(value, one, document, at).length === 0)
			? []
			: [`${at}: matches none of the choices`];
	}
	const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
	const types = [schema.type ?? []].flat();
	const fits = types.some((t) => (t === "integer" ? Number.isInteger(value) : t === kind));
	if (types.length && !fits) return [`${at}: ${kind}, not ${types.join(" or ")}`];
	if (schema.enum && !schema.enum.includes(value)) return [`${at}: ${value} is not listed`];
	if (kind === "array" && schema.items) {
		const items = schema.items;
		return (value as unknown[]).flatMap((item, i) => faults(item, items, document, `${at}[${i}]`));
	}
	if (kind !== "object") return [];
	const object = value as Record<string, unknown>;
	const extra = schema.additionalProperties;
	return [
		...(schema.required ?? [])
			.filter((name) => !(name in object))
			.map((name) => `${at}.${name}: missing`),
		...Object.entries(object).flatMap(([name, inner]) => {
			const known = schema.properties?.[name] ?? (typeof extra === "object" ? extra : undefined);
			if (known) return faults(inner, known, document, `${at}.${name}`);
			return schema.properties && extra !== true ? [`${at}.${name}: not described`] : [];
		}),
	];
}
