import { config } from "#lib/server/config.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/** The model the administrator picked for titles, or null for "automatic". */
export function storedTitleModel(): string | null {
	// A saved value wins even when empty (choosing "automatic" sticks).
	const raw = config.getSaved("TITLE_MODEL") ?? appConfig.TITLE_MODEL ?? "";
	return raw.trim() || null;
}

/**
 * The administrator's title model, when the shared catalogue lists it. Undefined means Automatic:
 * each chat's own model writes its title.
 */
export function chosenTitleModel<M extends { id: string; name?: string }>(
	catalogue: M[]
): M | undefined {
	const ref = storedTitleModel();
	if (!ref) return undefined;
	return catalogue.find((m) => m.id === ref || m.name === ref);
}
