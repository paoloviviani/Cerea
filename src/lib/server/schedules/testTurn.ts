/** For specs that replace `driveTurn`: a turn that ends the way these updates say. */
import type { MessageUpdate } from "#lib/types/MessageUpdate.ts";
import { noteTurnEvent, type TurnReport } from "./chatTurn";

export function scriptedTurn(
	events: object[] = [{ type: "status", status: "finished" }],
	delayMs = 0
): { ended: Promise<TurnReport> } {
	const ended = (async () => {
		if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
		const report: TurnReport = { finished: false };
		for (const event of events) noteTurnEvent(report, event as MessageUpdate);
		return report;
	})();
	return { ended };
}
