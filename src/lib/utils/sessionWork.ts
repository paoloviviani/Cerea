/**
 * Work a session has going on with no turn of its own: subagents, and commands left running in the
 * background. Commands left running on purpose (`persistent`) never count.
 */
interface SessionWork {
	childSummary?: { running: number };
	background?: { running: number };
}

export const hasBackgroundWork = (session: SessionWork): boolean =>
	(session.childSummary?.running ?? 0) > 0 || (session.background?.running ?? 0) > 0;

/** A row of the panel that is at work: its turn runs, or something runs for it. */
export const isWorking = (session: SessionWork & { state: string }): boolean =>
	session.state === "running" || hasBackgroundWork(session);
