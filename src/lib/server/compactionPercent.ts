import { appConfig } from "#lib/server/appConfig.ts";

export const COMPACTION_PERCENT_MIN = 30;
export const COMPACTION_PERCENT_MAX = 90;
export const COMPACTION_PERCENT_DEFAULT = 80;

/**
 * The share of a model's context window (in percent) at which a long chat is summarised for the
 * model (`CHAT_COMPACTION_PERCENT`, ADR 0170): a whole number from 30 to 90, 80 when unset or
 * unreadable.
 */
export function compactionPercent(): number {
	const raw = (appConfig.CHAT_COMPACTION_PERCENT ?? "").trim();
	const value = raw === "" ? Number.NaN : Number(raw);
	if (!Number.isFinite(value)) return COMPACTION_PERCENT_DEFAULT;
	return Math.min(COMPACTION_PERCENT_MAX, Math.max(COMPACTION_PERCENT_MIN, Math.round(value)));
}
