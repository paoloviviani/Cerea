import { z } from "zod";

/**
 * A string that may gain values later (ADR 0169, section 3). Typed as the known values, so the
 * server can only answer one of them, but neither validated nor published as a closed enum: the
 * known values are listed as `x-extensible-enum`, and clients must accept others.
 */
export function openEnum<const T extends string>(
	values: readonly [T, ...T[]],
	description?: string
): z.ZodType<T, T> {
	return z.string().meta({
		"x-extensible-enum": [...values],
		description: [description, `Known values: ${values.join(", ")}. More may be added.`]
			.filter(Boolean)
			.join(" "),
	}) as unknown as z.ZodType<T, T>;
}
