import {
	CodeApiError,
	readWorkspaceFile,
	statWorkspaceFile,
	workspaceFileDownloadUrl,
} from "$lib/codeApi";
import type { PresentedLive } from "$lib/utils/presentedArtifacts";
import {
	artifactKindOfPresented,
	PRESENTED_TEXT_MAX,
	type PresentedFile,
} from "$lib/utils/presentedFile";

/** Distinct shown paths whose text is read ahead; the rest are read when opened. */
const READ_AHEAD = 8;

/**
 * The computer's current word on the files an agent showed in one session:
 * each one's state (still there, gone, unreadable), its current revision and,
 * for a page or document, its current text. Everything is read from the
 * computer by `files.stat` / `files.read` when the transcript shows the card
 * (or the panel opens), never kept by the chat: the file's bytes are not part
 * of the transcript, only its name.
 */
export class PresentedFilesStore {
	live = $state<Record<string, PresentedLive | undefined>>({});
	#deviceId: string;
	#workspaceId: string;
	#seen = new Map<string, string>(); // path -> revision last looked up for
	#inflight = new Set<string>();

	constructor(deviceId: string, workspaceId: string) {
		this.#deviceId = deviceId;
		this.#workspaceId = workspaceId;
	}

	/** Look up what a transcript names: one stat per distinct path, text for the most recent. */
	async sync(shown: PresentedFile[]): Promise<void> {
		const latest = new Map<string, PresentedFile>();
		for (const p of shown) latest.set(p.path, p);
		const paths = [...latest.values()];
		const ahead = new Set(
			paths
				.filter((p) => artifactKindOfPresented(p.kind) && p.size <= PRESENTED_TEXT_MAX)
				.slice(-READ_AHEAD)
				.map((p) => p.path)
		);
		await Promise.all(paths.map((p) => this.#lookup(p, ahead.has(p.path), false)));
	}

	/** Look the file up again (the panel opened): a changed file is read anew. */
	async refresh(p: PresentedFile): Promise<void> {
		await this.#lookup(p, artifactKindOfPresented(p.kind) !== undefined, true);
	}

	async #lookup(p: PresentedFile, withText: boolean, force: boolean): Promise<void> {
		const key = p.path;
		const known = this.live[key];
		const wantsText = withText && known?.state === "ok" && known.text === undefined;
		// Seen this revision of the shown call and needing nothing more: nothing to ask.
		if (!force && known && !wantsText && this.#seen.get(key) === p.revision) return;
		if (this.#inflight.has(key)) return;
		this.#inflight.add(key);
		try {
			const { entry } = await statWorkspaceFile(this.#deviceId, this.#workspaceId, p.path);
			// A link that stays in the workspace reads like the file it points at.
			const link = entry.type === "symlink" && entry.symlink && !entry.symlink.escapes;
			if (entry.type !== "file" && !(link && !entry.symlink?.dangling)) {
				this.live[key] = { state: entry.symlink?.dangling ? "gone" : "error" };
				return;
			}
			const unchanged = known?.revision === entry.revision && known?.text !== undefined;
			let text = unchanged ? known?.text : undefined;
			if (withText && text === undefined) {
				if (entry.type === "file" && entry.size > PRESENTED_TEXT_MAX) {
					this.live[key] = { state: "error", revision: entry.revision };
					return;
				}
				text = await this.#readAll(p.path);
			}
			this.live[key] = { state: "ok", revision: entry.revision, text };
			this.#seen.set(key, p.revision);
		} catch (err) {
			this.#seen.set(key, p.revision);
			// "gone" only when the computer says there is no such file; anything
			// else (offline, not allowed, a timeout) is "couldn't read it".
			this.live[key] = {
				state: err instanceof CodeApiError && err.status === 404 ? "gone" : "error",
			};
		} finally {
			this.#inflight.delete(key);
		}
	}

	async #readAll(path: string): Promise<string> {
		let out = "";
		let offset = 0;
		for (;;) {
			const chunk = await readWorkspaceFile(this.#deviceId, this.#workspaceId, path, offset);
			if (chunk.encoding !== "utf-8") throw new CodeApiError("not text", 415);
			out += chunk.content ?? "";
			if (chunk.eof || chunk.length <= 0) return out;
			offset += chunk.length;
			if (offset > PRESENTED_TEXT_MAX) throw new CodeApiError("too large", 413);
		}
	}

	/** The file's bytes, for Download and an inline image: `files.download` through the chat. */
	async bytes(path: string): Promise<Uint8Array<ArrayBuffer>> {
		const res = await fetch(workspaceFileDownloadUrl(this.#deviceId, this.#workspaceId, path));
		if (!res.ok) throw new CodeApiError(await res.text(), res.status);
		return new Uint8Array(await res.arrayBuffer());
	}
}
