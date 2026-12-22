/**
 * MongoDB 4.4 refuses an update whose value has a key starting with "$" below the top of a
 * message (a tool argument named `$filter`, a JSON schema's `$ref` in a tool's output), and with
 * it the whole save of the answer. Newer servers take such keys, so nothing is changed there:
 * only a write the server refused for this is made again, with "＄" (U+FF04) for the leading "$".
 * The model's own arguments are replayed from their raw JSON string, which this leaves alone.
 */

/** DollarPrefixedFieldName and InvalidDBRef: by code, the wording varies with the key. */
const REFUSAL_CODES = new Set<unknown>([52, 55]);

/** A copy with no key starting with "$"; the value itself when it has none. */
function withoutDollarKeys(value: unknown): unknown {
	if (Array.isArray(value)) {
		const copy = value.map(withoutDollarKeys);
		return copy.some((item, i) => item !== value[i]) ? copy : value;
	}
	// Only plain objects: dates, ids and binary stay as they are.
	if (value === null || typeof value !== "object") return value;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return value;
	let changed = false;
	const entries = Object.entries(value).map(([key, item]) => {
		const safeKey = key.startsWith("$") ? `＄${key.slice(1)}` : key;
		const safeItem = withoutDollarKeys(item);
		if (safeKey !== key || safeItem !== item) changed = true;
		return [safeKey, safeItem];
	});
	return changed ? Object.fromEntries(entries) : value;
}

/** Runs `write` with the fields of a `$set`, and again in the form an older server takes. */
export async function setStorable<T>(
	fields: Record<string, unknown>,
	write: (fields: Record<string, unknown>) => Promise<T>
): Promise<T> {
	try {
		return await write(fields);
	} catch (err) {
		if (!REFUSAL_CODES.has((err as { code?: unknown } | null)?.code)) throw err;
		const safe = withoutDollarKeys(fields) as Record<string, unknown>;
		if (safe === fields) throw err;
		return write(safe);
	}
}
