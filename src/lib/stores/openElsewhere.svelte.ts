/**
 * A turn refused because the session is open in a terminal (ADR 0180 item 18): the one question
 * the panel asks about it, for a message, a command and "Compact now" alike. `OpenElsewhereDialog`
 * shows it.
 */
import { CodeApiError } from "#lib/code/client.ts";

export interface ElsewhereQuestion {
	/** The user may go on all the same; false for an engine that locks the session. */
	force: boolean;
	/** galopin's name of the engine. */
	agent: string;
	answer: (goOn: boolean) => void;
}

export const openElsewhere = $state<{ question: ElsewhereQuestion | null }>({ question: null });

export const isOpenElsewhere = (err: unknown): err is CodeApiError =>
	err instanceof CodeApiError && err.code === "open_elsewhere";

function ask(err: CodeApiError): Promise<boolean> {
	openElsewhere.question?.answer(false);
	return new Promise((resolve) => {
		openElsewhere.question = {
			force: err.details?.force === true,
			agent: typeof err.details?.agent === "string" ? err.details.agent : "",
			answer: (goOn) => {
				openElsewhere.question = null;
				resolve(goOn);
			},
		};
	});
}

/** Sends; where the session is open elsewhere, asks, and sends with `force` on "Continue here".
 * Otherwise the refusal is thrown, and nothing was sent. */
export async function unlessOpenElsewhere<T>(send: (force: boolean) => Promise<T>): Promise<T> {
	try {
		return await send(false);
	} catch (err) {
		if (isOpenElsewhere(err) && (await ask(err))) return send(true);
		throw err;
	}
}
