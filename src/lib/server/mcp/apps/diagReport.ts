/** What the MCP App diagnostics route accepts and keeps (see the route's header). */
import { createSlidingWindowLimit } from "../../slidingWindowLimit";

/** The kinds the card's shim can report. The message text is never sent, never logged. */
export const DIAG_KINDS = ["error", "resource", "rejection", "csp", "closed"] as const;

const MAX_REPORTS_PER_MINUTE = 10;
const reports = createSlidingWindowLimit([{ max: MAX_REPORTS_PER_MINUTE, windowMs: 60_000 }]);

/** Scheme, host and path of an address, nothing after: no query, no fragment, no credentials. */
export function reduceSource(value: string | undefined): string | undefined {
	if (!value) return undefined;
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return parsed.protocol;
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.slice(0, 200);
	} catch {
		return undefined;
	}
}

/**
 * Records a report under a bucket and says whether it is within the limit. In process: each
 * replica keeps its own bucket, so a user gets the allowance from every replica that serves them.
 */
export function reportAllowed(key: string, now = Date.now()): boolean {
	return reports.allowed(key, now);
}

export function pruneReports(now = Date.now()): void {
	reports.prune(now);
}

export function resetReports(): void {
	reports.reset();
}
