import { base } from "$app/paths";
import type { ArtifactEdit } from "$lib/types/Message";

/**
 * The client side of the artifact-edit protocol (`routes/conversation/[id]/artifact-edit`) for an
 * editor that is not the Markdown one (the table grid): it says "an editor is open" with a heartbeat,
 * learns of the assistant's turn lock from the answer, saves a hand edit as a `user` version, and
 * acknowledges the lock once the editor has saved. The Markdown editor does the same inline
 * (`ArtifactEditor.svelte`).
 */
export class ArtifactEditLink {
	/** The assistant's turn holds the artifact: the editor saves and goes read-only. */
	locked = $state(false);
	/** The turn that held it has ended (and a window other than the one that ran it may need to refresh). */
	released = $state(false);
	readonly key = crypto.randomUUID();
	#timer: ReturnType<typeof setInterval> | undefined;
	#stopped = false;
	#url: string;
	#identifier: string;

	constructor(
		conversationId: string,
		identifier: string,
		private intervalMs = 1500
	) {
		this.#url = `${base}/conversation/${conversationId}/artifact-edit`;
		this.#identifier = identifier;
	}

	#post(body: Record<string, unknown>, keepalive = false) {
		return fetch(this.#url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ identifier: this.#identifier, key: this.key, ...body }),
			keepalive,
		});
	}

	/** Starts the heartbeat. */
	start() {
		void this.#beat();
		this.#timer = setInterval(() => void this.#beat(), this.intervalMs);
	}

	async #beat() {
		if (this.#stopped) return;
		try {
			const res = await this.#post({ action: "beat" });
			if (!res.ok) return;
			const state = (await res.json()) as { locked: boolean };
			if (state.locked && !this.locked) this.locked = true;
			else if (!state.locked && this.locked) {
				this.locked = false;
				this.released = true;
			}
		} catch {
			// The next beat tries again.
		}
	}

	/** Says the editor has nothing more to save: the assistant may go on. */
	async ack() {
		await this.#post({ action: "ack" }).catch(() => undefined);
	}

	/**
	 * Saves the artifact as this session's version. Throws on a refusal (409: it changed since the
	 * editor opened) so the editor stays open with its changes.
	 */
	async save(args: {
		messageId: string;
		baseVersion: number;
		content: string;
		session: string;
		beforeAssistant?: boolean;
	}): Promise<ArtifactEdit | null> {
		// The editing session is the grid's own: one version per session, whoever beats.
		const res = await fetch(this.#url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				action: "save",
				identifier: this.#identifier,
				key: args.session,
				messageId: args.messageId,
				baseVersion: args.baseVersion,
				content: args.content,
				...(args.beforeAssistant ? { beforeAssistant: true } : {}),
			}),
		});
		if (!res.ok) throw new Error(String(res.status));
		const body = (await res.json()) as { unchanged: boolean; edit: ArtifactEdit };
		return body.unchanged ? null : body.edit;
	}

	/** Stops the heartbeat and says the editor is gone. */
	stop(keepalive = false) {
		this.#stopped = true;
		clearInterval(this.#timer);
		void this.#post({ action: "close" }, keepalive).catch(() => undefined);
	}
}
