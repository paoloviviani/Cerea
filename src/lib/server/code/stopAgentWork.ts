/**
 * Stop the agent work of a computer switched off for agents (`agentUse.ts`): cancel what its
 * sessions are doing and close its running terminals. It runs on the connection the computer comes
 * back on, held as connectors-only by then (`machines.ts`), so it is handed that connection's raw
 * `send`, limited to these four ops, which galopin still serves.
 */
import { OpError, type Session, type Terminal, type OpName } from "#lib/types/machineProtocol.ts";

export type StopOp = Extract<
	OpName,
	"session.list" | "session.cancel" | "terminal.list" | "terminal.close"
>;

/** Mutable so a spec can keep its waits short. The wait is longer than the 750 ms after which
 * galopin tells an idle parent its subagent was cancelled, which starts the parent again. */
export const stopPassTiming = { waitMs: 1_500, maxRounds: 7 };

/**
 * Stop until two listings in a row find nothing running, or the connection is replaced. Throws when
 * a listing fails or work is still running after the last round.
 */
export async function stopAgentWork(
	send: <T>(op: StopOp, args: unknown) => Promise<T>,
	isCurrent: () => boolean
): Promise<void> {
	const running = async () => {
		const { sessions, complete } = await send<{ sessions: Session[]; complete?: boolean }>(
			"session.list",
			{}
		);
		const open = sessions.filter(
			(s) =>
				s.status === "busy" ||
				s.status === "retry" ||
				s.pendingPermissions > 0 ||
				(s.background?.running ?? 0) > 0
		);
		// Nothing running in a listing that is not whole says nothing: as a failed listing. Also
		// where it names the engines it lacks: this stops all of them.
		if (open.length === 0 && complete === false) {
			throw new Error("the computer could not list all its sessions");
		}
		return open;
	};
	const openTerminals = async () => {
		try {
			const { terminals } = await send<{ terminals: Terminal[] }>("terminal.list", {});
			return terminals.filter((t) => t.state === "running");
		} catch (err) {
			// A galopin without terminals, or one whose own policy denies them: none is running.
			if (err instanceof OpError && (err.code === "unsupported" || err.code === "forbidden")) {
				return [];
			}
			throw err;
		}
	};

	let quiet = 0;
	let refused: unknown;
	for (let round = 0; round < stopPassTiming.maxRounds; round++) {
		if (round > 0) await new Promise((r) => setTimeout(r, stopPassTiming.waitMs));
		if (!isCurrent()) return;
		// Apart: a broken engine lists no sessions, and its terminals still have to close.
		const listed = await Promise.allSettled([running(), openTerminals()]);
		const [sessions, terminals] = listed.map((l) => (l.status === "fulfilled" ? l.value : []));
		const failed = listed.find((l) => l.status === "rejected");
		if (sessions.length === 0 && terminals.length === 0) {
			if (failed) throw failed.reason;
			if (++quiet === 2) return;
			continue;
		}
		quiet = 0;
		if (!isCurrent()) return;
		// The next listing is what says whether these worked.
		const results = await Promise.allSettled([
			...sessions.map((s) => send("session.cancel", { sessionId: s.id, background: true })),
			...terminals.map((t) => send("terminal.close", { terminalId: t.id })),
		]);
		refused = results.find((r) => r.status === "rejected")?.reason ?? refused;
	}
	throw new Error("work was still running after the last round", { cause: refused });
}
