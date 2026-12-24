import { config } from "#lib/server/config.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/** The slice of a catalogue model that choosing a title model needs. */
export interface TitleModelCandidate {
	id: string;
	name?: string;
	supportsReasoning?: boolean;
	/** Hidden from users (env `unlisted` or hidden by an administrator). */
	unlisted?: boolean;
}

/** The model the administrator picked for titles, or null for "automatic". */
export function storedTitleModel(): string | null {
	// A saved value wins even when empty (choosing "automatic" sticks).
	const raw = config.getSaved("TITLE_MODEL") ?? appConfig.TITLE_MODEL ?? "";
	return raw.trim() || null;
}

const matches = (m: TitleModelCandidate, ref: string) => m.id === ref || m.name === ref;

/**
 * Which model writes a chat's title. `catalogue` is what this user may run
 * (`callableModels`): a title is sent as them, so nothing outside it is chosen.
 *
 *  1. The administrator's choice (Administration -> Assistant), when the user
 *     has it, whatever the chat runs on.
 *  2. `TASK_MODEL`, when set and the user has it, likewise.
 *  3. Automatic: a hidden model that does not reason (an administrator set it
 *     aside for internal tasks), else the conversation's own model when it does
 *     not reason, else the first listed model that does not, else the
 *     conversation's model. "First listed" never means a user's own-key model:
 *     a chat on another model is not sent to their provider for its title.
 *     A reasoning model spends the small title budget thinking and returns
 *     nothing, which is what left chats with their first five words.
 *
 * `convModel` is the conversation's model with a custom id already resolved to
 * its base: the gateway has never heard of the custom id.
 *
 * Undefined, so nothing is sent, when neither 1 nor 2 applies and `convModel` is
 * a user's own (`my/`) model that `catalogue` does not have (it could not be
 * read, or the model is gone): an automatic pick would send that chat's text to
 * a provider nobody chose.
 */
export function pickTitleModel(args: {
	stored: string | null;
	env: string | undefined;
	convModel: string;
	catalogue: TitleModelCandidate[];
}): string | undefined {
	const { stored, env, convModel, catalogue } = args;
	if (stored) {
		const chosen = catalogue.find((m) => matches(m, stored));
		if (chosen) return chosen.id;
	}
	const taskRef = env?.trim();
	if (taskRef) {
		const task = catalogue.find((m) => matches(m, taskRef));
		if (task) return task.id;
	}
	if (convModel.startsWith("my/") && !catalogue.some((m) => matches(m, convModel))) return;
	const aside = catalogue.find((m) => m.unlisted && !m.supportsReasoning);
	if (aside) return aside.id;
	const own = catalogue.find((m) => matches(m, convModel));
	if (own && !own.supportsReasoning) return own.id;
	const plain = catalogue.find(
		(m) => !m.supportsReasoning && !m.unlisted && !m.id.startsWith("my/")
	);
	return plain?.id ?? convModel;
}
