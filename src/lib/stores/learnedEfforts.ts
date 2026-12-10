import { writable } from "svelte/store";
import { normaliseEfforts, type ReasoningEffort } from "$lib/utils/reasoningEfforts";

/**
 * The thinking levels a provider has told this browser session a model takes
 * (its own refusal listed them), by settings model id. They win over what the
 * catalogue declares, which may be wrong or silent, and last for the session.
 */
const KEY = "chat.learnedEfforts";

function read(): Record<string, ReasoningEffort[]> {
	try {
		const raw = globalThis.sessionStorage?.getItem(KEY);
		const parsed = raw ? (JSON.parse(raw) as Record<string, string[]>) : {};
		const out: Record<string, ReasoningEffort[]> = {};
		for (const [id, levels] of Object.entries(parsed)) {
			const clean = normaliseEfforts(levels);
			if (clean) out[id] = clean;
		}
		return out;
	} catch {
		return {};
	}
}

function createStore() {
	const { subscribe, update, set } = writable<Record<string, ReasoningEffort[]>>(read());
	return {
		subscribe,
		learn(modelId: string, levels: readonly string[]) {
			const clean = normaliseEfforts(levels);
			if (!clean) return;
			update((all) => {
				const next = { ...all, [modelId]: clean };
				try {
					globalThis.sessionStorage?.setItem(KEY, JSON.stringify(next));
				} catch {
					// Private mode: the session still has it in memory.
				}
				return next;
			});
		},
		/** For tests. */
		reset() {
			set({});
			try {
				globalThis.sessionStorage?.removeItem(KEY);
			} catch {
				// ignore
			}
		},
	};
}

export const learnedEfforts = createStore();
