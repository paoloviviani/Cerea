/**
 * Text waiting to be put into a /code composer: the diff review's and the file
 * viewer's "Ask about this" leave a quoted block here, and the agent's composer
 * (which owns its draft) takes it and appends it. Keyed by the composer's draft
 * key, so a quote for one agent never lands in another's. Never sent by itself.
 */
class ComposerQuotes {
	private pending = $state<Record<string, string>>({});

	/** Queue `text` for the composer with this key (appended after any queued). */
	add(key: string, text: string) {
		this.pending = { ...this.pending, [key]: (this.pending[key] ?? "") + text };
	}

	has(key: string): boolean {
		return key in this.pending;
	}

	/** Remove and return what is queued for the key, if anything. */
	take(key: string): string | null {
		const text = this.pending[key];
		if (text === undefined) return null;
		const { [key]: _gone, ...rest } = this.pending;
		void _gone;
		this.pending = rest;
		return text;
	}
}

export const composerQuotes = new ComposerQuotes();

/** `draft` with `quote` appended: a blank line between them, so the quote
 * stands as its own block. */
export function appendQuote(draft: string, quote: string): string {
	if (!draft.trim()) return quote;
	return draft.replace(/\s+$/, "") + "\n\n" + quote;
}
