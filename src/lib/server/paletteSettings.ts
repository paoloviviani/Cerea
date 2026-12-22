import { z } from "zod";
import { ACCENTS, BACKGROUNDS, SIDEBARS, paletteAttributes } from "#lib/utils/palettes.ts";
import { authCondition } from "#lib/server/auth.ts";
import { logger } from "#lib/server/logger.ts";
import { findSettings } from "#lib/server/settingsStore.ts";

/**
 * The palette fields of the settings schema, shared by both settings
 * endpoints (the client store saves through `/settings`, the v2 API carries
 * the same fields). An unknown value is *ignored* rather than rejected —
 * `.catch(undefined)` — so a stale or newer client posting a palette this
 * build does not know does not fail the whole settings save. (The background tone setting is gone:
 * an older client's `neutral` is not in the schema, so zod drops it and nothing is stored.)
 */
export const paletteFields = {
	accent: z.enum(ACCENTS).optional().catch(undefined),
	sidebar: z.enum(SIDEBARS).optional().catch(undefined),
	background: z.enum(BACKGROUNDS).optional().catch(undefined),
};

/**
 * What to `$set` for the palette: only the fields that were actually sent and
 * valid. Mongo would store an `undefined` as null and wipe a saved choice, so
 * an older client that omits the fields must leave them alone.
 */
export function palettePatch({
	accent,
	sidebar,
	background,
}: {
	accent?: z.infer<typeof paletteFields.accent>;
	sidebar?: z.infer<typeof paletteFields.sidebar>;
	background?: z.infer<typeof paletteFields.background>;
}) {
	return {
		...(accent && { accent }),
		...(sidebar && { sidebar }),
		...(background && { background }),
	};
}

/**
 * The `<html>` attributes for this request's person, for the first paint. A
 * failure here must never fail the page, so it degrades to the defaults.
 */
export async function paletteAttributesFor(locals: App.Locals): Promise<string> {
	try {
		const settings = await findSettings(authCondition(locals), {
			projection: { accent: 1, sidebar: 1, background: 1 },
		});
		return paletteAttributes(settings ?? {});
	} catch (err) {
		logger.debug({ err }, "palette lookup failed; rendering the default palette");
		return "";
	}
}
