import { config } from "#lib/server/config.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/** The model the administrator picked for titles, or null for "automatic". */
export function storedTitleModel(): string | null {
	// A saved value wins even when empty (choosing "automatic" sticks).
	const raw = config.getSaved("TITLE_MODEL") ?? appConfig.TITLE_MODEL ?? "";
	return raw.trim() || null;
}

/**
 * Titles are written for every user, so only a public model may be chosen for them. A gateway that
 * does not say (`isPublic` absent) allows the model.
 */
export const allowedForTitles = (model: { isPublic?: boolean }) => model.isPublic !== false;

/**
 * The administrator's title model, when the shared catalogue lists it and it is allowed.
 * Undefined means Automatic: each chat's own model writes its title.
 */
export function chosenTitleModel<M extends { id: string; name?: string; isPublic?: boolean }>(
	catalogue: M[]
): M | undefined {
	const ref = storedTitleModel();
	if (!ref) return undefined;
	return catalogue.find((m) => (m.id === ref || m.name === ref) && allowedForTitles(m));
}
