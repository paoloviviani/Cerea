/**
 * Thinking levels, shared by the server (what leaves for the gateway) and the
 * client (what the Effort menu offers and what the error card says).
 *
 * A model accepts only some levels, and no upstream advertises which (vLLM does
 * not), so the gateway catalogue declares them per model (Pystino
 * `reasoning_efforts`, null = unknown). Cerea never sends a level the model is
 * known not to accept: it maps the choice to the nearest one it does.
 */

/** Every level the gateway vocabulary knows, lowest first. `none` is `off` under the gateway's name. */
export const REASONING_EFFORTS = [
	"off",
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** What the menu offers for a model that has not declared its levels: today's behaviour. */
export const DEFAULT_EFFORT_LEVELS: ReasoningEffort[] = ["low", "medium", "high"];

const RANK: Record<ReasoningEffort, number> = {
	off: 0,
	none: 0,
	minimal: 1,
	low: 2,
	medium: 3,
	high: 4,
	xhigh: 5,
	max: 6,
};

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
	return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);
}

/** The levels a model declares, cleaned: known words only, lowest first, no repeats. Empty or absent is unknown. */
export function normaliseEfforts(
	list: readonly string[] | null | undefined
): ReasoningEffort[] | undefined {
	if (!list) return undefined;
	const seen = new Set<ReasoningEffort>();
	for (const item of list) {
		const level = item.trim().toLowerCase();
		if (isReasoningEffort(level)) seen.add(level);
	}
	if (seen.size === 0) return undefined;
	return [...seen].sort((a, b) => RANK[a] - RANK[b]);
}

const isOff = (level: ReasoningEffort) => RANK[level] === 0;

/**
 * The level to send for `chosen` on a model that accepts `supported`.
 *
 * - Unknown support (no list): `chosen` as it is.
 * - Supported: `chosen`. `off` and `none` are one level; the model's own
 *   spelling is used.
 * - Otherwise the nearest supported level that still thinks (medium goes to
 *   high when both neighbours are there, else to the one that is; xhigh goes
 *   down to high), never `off` unless the user chose it. `off` asked of a model
 *   without it goes to the lowest level that thinks.
 * - Nothing to map to (a model that only has `off`): undefined, send nothing.
 */
export function nearestEffort(
	chosen: ReasoningEffort,
	supported: readonly ReasoningEffort[] | undefined
): ReasoningEffort | undefined {
	if (!supported || supported.length === 0) return chosen;
	if (supported.includes(chosen)) return chosen;
	if (isOff(chosen)) {
		const spelled = supported.find(isOff);
		if (spelled) return spelled;
	}
	const thinking = supported.filter((level) => !isOff(level));
	if (thinking.length === 0) return undefined;
	if (isOff(chosen)) return [...thinking].sort((a, b) => RANK[a] - RANK[b])[0];
	let best: ReasoningEffort | undefined;
	for (const level of thinking) {
		if (!best) {
			best = level;
			continue;
		}
		const gap = Math.abs(RANK[level] - RANK[chosen]);
		const bestGap = Math.abs(RANK[best] - RANK[chosen]);
		// A tie goes to the higher level: asking for medium between low and high means thinking.
		if (gap < bestGap || (gap === bestGap && RANK[level] > RANK[best])) best = level;
	}
	return best;
}

/** What the Effort menu lists: the learned or declared levels, else the three it always had. */
export function menuEfforts(
	declared: readonly string[] | null | undefined,
	learned?: readonly string[] | null
): ReasoningEffort[] {
	return normaliseEfforts(learned) ?? normaliseEfforts(declared) ?? DEFAULT_EFFORT_LEVELS;
}

export interface EffortRefusal {
	/** The level the provider turned down, when its message names one. */
	rejected?: ReasoningEffort;
	/** The levels the provider says it takes; empty when the message lists none. */
	expected: ReasoningEffort[];
}

/**
 * Whether an error message is a provider refusing a thinking level, and what
 * it says it accepts. vLLM's reads `400 unsupported Qwen4 reasoning_effort
 * "medium"; expected xhigh, high, low, or off`; OpenAI's lists "Supported
 * values are: 'low', 'medium', and 'high'". Anything that does not mention
 * reasoning effort is not one.
 */
export function parseEffortRefusal(message: string | null | undefined): EffortRefusal | null {
	if (!message || !/reasoning[_ ]effort/i.test(message)) return null;
	if (
		!/unsupported|invalid|not supported|expected|supported values|(?:must|should) be one of|unknown/i.test(
			message
		)
	)
		return null;
	const named = /reasoning[_ ]effort\W{0,4}([a-z]+)/i.exec(message)?.[1]?.toLowerCase();
	const rejected = isReasoningEffort(named) ? named : undefined;
	const tail =
		/(?:expected|supported values(?: are)?|(?:must|should) be one of|one of)\s*[:=]?\s*(.+)$/is.exec(
			message
		)?.[1] ?? "";
	const words =
		tail.toLowerCase().match(/\b(?:off|none|minimal|low|medium|high|xhigh|max)\b/g) ?? [];
	return { rejected, expected: normaliseEfforts(words) ?? [] };
}
