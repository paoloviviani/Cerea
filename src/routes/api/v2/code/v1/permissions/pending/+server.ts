import { permissionsPending } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// The Needs-you inbox's one round trip per machine (`permissions.pending`, PROTOCOL.md §6): every
// pending permission and question with the session context to render and deep-link it. Passed
// through as the machine answered: a read of live machine state, never a queue.
export const GET = codeRoute(permissionsPending, async ({ link, deviceId }) => {
	const pending = await callOp(() => link.permissionsPending());
	// A relay ask renders from Cerea's record: load the ones this process has not seen.
	const { awaitRelayAsks, primeRelayCards } = await import("#lib/server/code/relay/cards.ts");
	const requests = (pending.permissions ?? []).map((p) => p.request);
	await primeRelayCards(deviceId, requests);
	await awaitRelayAsks(requests);
	const { withReviewNote } = await import("#lib/server/code/machineTimeline.ts");
	const { isAskHeld } = await import("#lib/server/review/wording.ts");
	return {
		// An ask the reviewer is still deciding is not the user's yet: it is not listed (and so not
		// counted, badged or notified) until it escalates or the watchdog hands it over.
		permissions: (pending.permissions ?? [])
			.filter((p) => !isAskHeld(p.request.id))
			.map((p) => ({
				...p,
				request: withReviewNote(p.request),
			})),
		questions: pending.questions ?? [],
	};
});

export const fallback = codeFallback;
