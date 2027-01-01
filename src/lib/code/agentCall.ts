/** The panel's calls about agents over `/api/v3`, refused as its screens have always read a refusal. */
import { CodeApiError } from "#lib/code/client.ts";
import { codeV3, type CodeV3Options } from "#lib/code/v3.ts";

/** The status a screen branches on where the API's differs. */
const PANEL_STATUS: Partial<Record<string, number>> = {
	not_supported_by_computer: 404,
	computer_offline: 502,
	computer_did_not_answer: 502,
	upstream_error: 502,
};

export function panelRefusal(err: unknown): unknown {
	if (!(err instanceof CodeApiError) || err.code === undefined) return err;
	// The sentences the panel has for the two refusals of the computer itself.
	const message =
		err.code === "computer_not_confirmed"
			? "That device is not paired yet."
			: err.message === "No such computer."
				? "No such paired device."
				: err.message;
	return new CodeApiError(message, PANEL_STATUS[err.code] ?? err.status, err.code, err.details);
}

export async function agentV3<T = void>(path: string, options?: CodeV3Options): Promise<T> {
	try {
		return await codeV3<T>(path, options);
	} catch (err) {
		throw panelRefusal(err);
	}
}

/** Whether a failed send may still have reached the computer. */
export function mayHaveArrived(err: unknown): boolean {
	if (!(err instanceof CodeApiError)) return true;
	if (err.code === undefined) return err.status >= 500;
	return ["computer_did_not_answer", "upstream_error", "internal"].includes(err.code);
}
