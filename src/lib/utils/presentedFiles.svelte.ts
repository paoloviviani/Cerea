import {
	CodeApiError,
	readWorkspaceFile,
	statWorkspaceFile,
	workspaceFileDownloadUrl,
} from "#lib/codeApi.ts";
import { isHtmlDeck } from "#lib/utils/artifacts.ts";
import { fetchWithinCap, OverCapError } from "#lib/utils/execution/files.ts";
import {
	bundlePage,
	PAGE_BUNDLE_MS,
	PAGE_MAX_BYTES,
	PageFileTooLarge,
	type PageFileReader,
} from "#lib/utils/pageBundle.ts";
import {
	copyKey,
	type PresentedCopies,
	type PresentedCopyText,
	type PresentedLive,
} from "#lib/utils/presentedArtifacts.ts";
import {
	agentVersionUrl,
	copyAgentFile,
	listAgentArtifacts,
	pruneAgentArtifact,
	saveAgentEdit,
	type AgentArtifact,
	type NotKeptReason,
} from "#lib/utils/agentArtifactsApi.ts";
import { callIdsOf, copyClassOf, isPageKind } from "#lib/utils/agentCopy.ts";
import { AgentEditRefused } from "#lib/utils/agentEdit.ts";
import {
	artifactKindOfPresented,
	PRESENTED_TEXT_MAX,
	type PresentedFile,
} from "#lib/utils/presentedFile.ts";

/** Distinct shown paths whose text is read ahead; the rest are read when opened. */
const READ_AHEAD = 8;
/** How many of a page's files are fetched at once. */
const FETCH_CONCURRENCY = 4;
/** Asset bytes kept so reopening a page does not download unchanged files again. */
const ASSET_CACHE_BYTES = 32 << 20;
const ASSET_CACHE_ENTRY_BYTES = 4 << 20;

/** At most `n` of the calls made through it run at once. */
function limiter(n: number) {
	let active = 0;
	const queue: (() => void)[] = [];
	return <T>(fn: () => Promise<T>): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			const run = () => {
				active++;
				fn()
					.then(resolve, reject)
					.finally(() => {
						active--;
						queue.shift()?.();
					});
			};
			if (active < n) run();
			else queue.push(run);
		});
}

/**
 * The computer's current word on the files an agent showed in one session:
 * each one's state (still there, gone, unreadable), its current revision and,
 * for a page or document, its current text. Everything is read from the
 * computer by `files.stat` / `files.read` when the transcript shows the card
 * (or the panel opens), never kept by the chat: the file's bytes are not part
 * of the transcript, only its name.
 *
 * Only the text is read ahead. A page is bundled with its files when the panel
 * opens it (and again whenever an opened page changes): the files it names are
 * downloaded then, four at a time, and kept by path and revision for as long as
 * the store lives, so opening it again downloads only what changed.
 */
export class PresentedFilesStore {
	live = $state<Record<string, PresentedLive | undefined>>({});
	/** What Cerea kept of the shown files, by path (ADR 0150 item 3), and the computer's name. */
	copies = $state<Record<string, AgentArtifact | undefined>>({});
	machine = $state("");
	/** The list of copies was read, or could not be: a file with none has none. */
	copiesRead = $state(false);
	/** A copy's text (and a page's preview) once read back from Cerea, by `copyKey`. */
	texts = $state<Record<string, PresentedCopyText | undefined>>({});
	/** A shown file the session could not keep, by path: the copy was past a cap. */
	notKept = $state<Record<string, { callId: string; reason: NotKeptReason } | undefined>>({});
	#deviceId: string;
	#workspaceId: string;
	#sessionId: string | undefined;
	#copiesLoaded: Promise<void> | undefined;
	#copying = new Map<string, Promise<void>>();
	/** Shows the server refused (404): not asked again for the page's life. */
	#refused = new Set<string>();
	#reading = new Map<string, Promise<void>>();
	/** The files a page loaded the last time it was bundled from the computer, by path. */
	#sources = new Map<string, string[]>();
	#seen = new Map<string, string>(); // path -> revision last looked up for
	#inflight = new Map<string, Promise<void>>();
	/** A page's own text as read, so bundling it again reads only the files it names. */
	#raw = new Map<string, { revision: string; text: string }>();
	/** A page's files by path and revision (oldest first, bounded). */
	#assets = new Map<string, { revision: string; bytes: Uint8Array }>();
	#assetBytes = 0;

	constructor(deviceId: string, workspaceId: string, sessionId?: string) {
		this.#deviceId = deviceId;
		this.#workspaceId = workspaceId;
		this.#sessionId = sessionId;
	}

	/** What the cards and the registry need of the copies. */
	get kept(): PresentedCopies {
		return {
			machine: this.machine,
			copies: this.copies,
			texts: this.texts,
			notKept: this.notKept,
		};
	}

	/** Read the session's copies from Cerea (once): they are there with the computer offline. */
	loadCopies(): Promise<void> {
		const session = this.#sessionId;
		if (!session) return Promise.resolve();
		this.#copiesLoaded ??= listAgentArtifacts(this.#deviceId, session).then(
			(found) => {
				if (typeof found?.machine === "string") this.machine = found.machine;
				if (!Array.isArray(found?.artifacts)) return;
				for (const artifact of found.artifacts) this.copies[artifact.path] = artifact;
			},
			() => undefined
		);
		void this.#copiesLoaded.then(() => (this.copiesRead = true));
		return this.#copiesLoaded;
	}

	/** Whether a shown file is one Cerea keeps a copy of (the server decides again). */
	copyable(p: PresentedFile): boolean {
		return this.#sessionId !== undefined && copyClassOf(p.path, p.kind) !== null;
	}

	/**
	 * The user opened this file's card or panel: keep a copy in Cerea if there is none for this show
	 * yet (ADR 0150 item 3). Never at show time. A file the session cannot keep (past a cap) is
	 * remembered, so the card can say it opens from the computer; a computer that cannot be reached
	 * is no failure, the next open tries again.
	 */
	async openCopy(p: PresentedFile): Promise<void> {
		const session = this.#sessionId;
		if (!session || !this.copyable(p)) return;
		await this.loadCopies();
		const have = this.copies[p.path];
		if (have?.versions.some((v) => callIdsOf(v).includes(p.callId))) return;
		const state = this.live[p.path]?.state;
		if (state === "gone" || state === "error") return;
		// The server refused this show (404): it will say so again, and each time costs it machine ops.
		if (this.#refused.has(p.callId)) return;
		// Keyed by the show, not the path: opening a second show of the same file is its own copy.
		const pending = this.#copying.get(p.callId);
		if (pending) return pending;
		const run = (async () => {
			const sources = this.#sources.get(p.path);
			const answer = await copyAgentFile({
				device: this.#deviceId,
				workspaceId: this.#workspaceId,
				sessionId: session,
				path: p.path,
				callId: p.callId,
				...(isPageKind(p.path, p.kind) && sources?.length ? { sources } : {}),
			}).catch(() => undefined);
			if (!answer) return;
			if (answer.copied) {
				this.copies[p.path] = answer.artifact;
				delete this.notKept[p.path];
			} else if (answer.reason === "refused") {
				this.#refused.add(p.callId);
			} else if (answer.reason === "cap" || answer.reason === "too_large") {
				this.notKept[p.path] = { callId: p.callId, reason: answer.reason };
			}
		})().finally(() => this.#copying.delete(p.callId));
		this.#copying.set(p.callId, run);
		return run;
	}

	/**
	 * Read a copied version back from Cerea: its text and, for a page, the preview bundled from the
	 * files kept with it (the copy is never the inlined document). Opens with the computer offline.
	 */
	async readCopy(p: PresentedFile, sha256: string): Promise<void> {
		const artifact = this.copies[p.path];
		const version = artifact?.versions.find((v) => v.sha256 === sha256);
		if (!artifact || !version) return;
		const key = copyKey(artifact.id, sha256);
		// A read that failed is tried again when the file is opened again.
		if (this.texts[key] && !this.texts[key].failed) return;
		const pending = this.#reading.get(key);
		if (pending) return pending;
		const run = (async () => {
			try {
				const buffer = await fetchWithinCap(
					agentVersionUrl(artifact.id, version.id),
					PRESENTED_TEXT_MAX
				);
				// A text that is not valid UTF-8 is read lossily for the preview, and marked so that it is
				// never edited and written back (the server refuses it too).
				let lossy = false;
				let text: string;
				try {
					text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
				} catch {
					lossy = true;
					text = new TextDecoder("utf-8").decode(buffer);
				}
				const isPage = p.kind === "html" || (p.kind === "slides" && isHtmlDeck(text));
				if (!isPage) {
					this.texts[key] = { text, ...(lossy ? { lossy } : {}) };
					return;
				}
				this.texts[key] = { text, ...(lossy ? { lossy } : {}) };
				const kept = new Map(version.files.map((f) => [f.path, f.size]));
				const abort = new AbortController();
				const timer = setTimeout(() => abort.abort(), PAGE_BUNDLE_MS);
				try {
					const bundle = await bundlePage(
						text,
						p.path,
						async (path, remaining) => {
							const size = kept.get(path);
							if (size === undefined) throw new CodeApiError("not kept", 404);
							if (size > remaining) throw new PageFileTooLarge();
							return new Uint8Array(
								await fetchWithinCap(
									agentVersionUrl(artifact.id, version.id, path),
									remaining,
									abort.signal
								)
							);
						},
						{ deck: p.kind === "slides" }
					);
					this.texts[key] = { text, previewHtml: bundle.html, notLoaded: bundle.notLoaded };
				} catch {
					// Not bundling is no reason to lose the page: it previews as it is.
					this.texts[key] = { text, previewHtml: text };
				} finally {
					clearTimeout(timer);
					abort.abort();
				}
			} catch {
				this.texts[key] = { text: "", failed: true };
			}
		})().finally(() => this.#reading.delete(key));
		this.#reading.set(key, run);
		return run;
	}

	/**
	 * The user's edit of a kept file, written back to the computer as a `user` version (ADR 0150
	 * item 4). It edits the newest copy, so the write is guarded by that copy's revision: a file
	 * changed on the computer since is a conflict and stays as it is. On success the list of copies
	 * is the server's, the new version's text is what was saved, and the computer's current file is
	 * that text at the new revision (so the panel offers no second "current file" after the copies).
	 * Throws `AgentEditRefused` when the write did not land; the caller keeps the user's changes.
	 *
	 * `baseVersionId` is the copy the editing session started from, kept by the caller for every save
	 * of the session (the one each save answers is the next one's): never the newest copy at the
	 * time of the save, which would let an edit of an old text overwrite a copy that arrived since.
	 * Resolves with the version the next save of the session is based on.
	 */
	async saveEdit(
		path: string,
		content: string,
		session: string,
		baseVersionId: string
	): Promise<string> {
		const artifact = this.copies[path];
		if (!artifact) throw new AgentEditRefused("unsupported");
		const answer = await saveAgentEdit(artifact.id, { baseVersionId, content, session });
		if (!answer.saved) {
			if ("unchanged" in answer) return baseVersionId;
			throw new AgentEditRefused(answer.reason);
		}
		this.copies[path] = answer.artifact;
		const made = answer.artifact.versions.at(-1);
		if (!made) return baseVersionId;
		this.texts[copyKey(answer.artifact.id, made.sha256)] = { text: content };
		if (made.revision) {
			this.live[path] = { state: "ok", revision: made.revision, text: content };
			this.#raw.set(path, { revision: made.revision, text: content });
		}
		return made.id;
	}

	/** "Delete older versions": keep the latest, drop the rest, then read the session's copies again. */
	async deleteOlder(path: string): Promise<{ deleted: number; keptShared: number }> {
		const artifact = this.copies[path];
		if (!artifact) return { deleted: 0, keptShared: 0 };
		const { deleted, keptShared, keptVersionIds } = await pruneAgentArtifact(artifact.id);
		// Keep exactly what the server kept.
		const left = artifact.versions.filter((v) => keptVersionIds.includes(v.id));
		this.copies[path] = left.length ? { ...artifact, versions: left } : undefined;
		return { deleted, keptShared };
	}

	/** Look up what a transcript names: one stat per distinct path, text for the most recent. */
	async sync(shown: PresentedFile[]): Promise<void> {
		void this.loadCopies();
		const latest = new Map<string, PresentedFile>();
		for (const p of shown) {
			// A file shown again counts as recent.
			latest.delete(p.path);
			latest.set(p.path, p);
		}
		const paths = [...latest.values()];
		const ahead = new Set(
			paths
				.filter((p) => artifactKindOfPresented(p.kind) && p.size <= PRESENTED_TEXT_MAX)
				.slice(-READ_AHEAD)
				.map((p) => p.path)
		);
		await Promise.all(
			paths.map((p) =>
				this.#lookup(p, {
					// A file already read stays read when it is shown again with other content.
					// One that could not be read is tried again, or the panel would say it is loading.
					text:
						ahead.has(p.path) ||
						this.live[p.path]?.text !== undefined ||
						this.live[p.path]?.state === "error",
					// A page that was opened stays bundled when the file changes under it.
					bundle: this.live[p.path]?.previewHtml !== undefined,
					force: false,
				})
			)
		);
	}

	/** Look the file up again (the panel opened): a changed file is read anew, a page bundled. */
	async refresh(p: PresentedFile): Promise<void> {
		await this.#lookup(p, {
			text: artifactKindOfPresented(p.kind) !== undefined,
			bundle: true,
			force: true,
		});
	}

	async #lookup(
		p: PresentedFile,
		o: { text: boolean; bundle: boolean; force: boolean }
	): Promise<void> {
		const key = p.path;
		const pending = this.#inflight.get(key);
		if (pending) {
			// A look-up already under way is enough, unless this one asks to start over:
			// then it follows it (a panel that opens mid-sync still gets its bundle).
			if (!o.force) return;
			await pending;
		}
		const known = this.live[key];
		const wantsText = o.text && known?.state === "ok" && known.text === undefined;
		// Seen this revision of the shown call and needing nothing more: nothing to ask.
		if (!o.force && known && !wantsText && this.#seen.get(key) === p.revision) return;
		const run = this.#load(p, o);
		this.#inflight.set(key, run);
		try {
			await run;
		} finally {
			if (this.#inflight.get(key) === run) this.#inflight.delete(key);
		}
	}

	async #load(
		p: PresentedFile,
		o: { text: boolean; bundle: boolean; force: boolean }
	): Promise<void> {
		const key = p.path;
		const known = this.live[key];
		try {
			const { entry } = await statWorkspaceFile(this.#deviceId, this.#workspaceId, p.path);
			// A link that stays in the workspace reads like the file it points at.
			const link = entry.type === "symlink" && entry.symlink && !entry.symlink.escapes;
			if (entry.type !== "file" && !(link && !entry.symlink?.dangling)) {
				this.live[key] = { state: entry.symlink?.dangling ? "gone" : "error" };
				return;
			}
			// A link has no revision to compare: it is read again on a forced refresh.
			const unchanged =
				entry.revision !== undefined &&
				known?.revision === entry.revision &&
				known?.text !== undefined;
			let text = unchanged ? known?.text : undefined;
			let previewHtml = unchanged ? known?.previewHtml : undefined;
			let notLoaded = unchanged ? known?.notLoaded : undefined;
			if (o.text && text === undefined) {
				if (entry.type === "file" && entry.size > PRESENTED_TEXT_MAX) {
					this.live[key] = { state: "error", revision: entry.revision };
					return;
				}
				const cached = this.#raw.get(key);
				let raw = cached && cached.revision === entry.revision ? cached.text : undefined;
				if (raw === undefined) {
					raw = await this.#readAll(p.path);
					if (entry.revision !== undefined)
						this.#raw.set(key, { revision: entry.revision, text: raw });
				}
				text = raw;
				previewHtml = undefined;
				notLoaded = undefined;
				// The source is in: show it (its preview, for a page, waits for the bundle below).
				this.live[key] = { state: "ok", revision: entry.revision, text };
			}
			const isPage =
				text !== undefined && (p.kind === "html" || (p.kind === "slides" && isHtmlDeck(text)));
			// A page is bundled anew when asked for (the panel opened): the files it names
			// can change without the page's own revision doing so.
			if (isPage && o.bundle && (o.force || previewHtml === undefined)) {
				// What is fetched ahead, and its limit, belong to this call alone; the signal ends
				// every download of it when the bundle is done or its time is up.
				const warm = new Map<string, Promise<Uint8Array>>();
				const readPaths: string[] = [];
				const run = limiter(FETCH_CONCURRENCY);
				const abort = new AbortController();
				const timer = setTimeout(() => abort.abort(), PAGE_BUNDLE_MS);
				try {
					const bundle = await bundlePage(
						text as string,
						p.path,
						this.#pageReader(warm, abort.signal, readPaths),
						{
							deck: p.kind === "slides",
							prefetch: (paths) => this.#warmUp(paths, warm, run, abort.signal),
						}
					);
					previewHtml = bundle.html;
					notLoaded = bundle.notLoaded;
					this.#sources.set(key, readPaths);
				} catch {
					// Not bundling is no reason to lose the page: it previews as it is.
					previewHtml = text;
					notLoaded = undefined;
				} finally {
					clearTimeout(timer);
					abort.abort();
				}
			}
			this.live[key] = { state: "ok", revision: entry.revision, text, previewHtml, notLoaded };
			this.#seen.set(key, p.revision);
		} catch (err) {
			this.#seen.set(key, p.revision);
			// "gone" only when the computer says there is no such file; anything
			// else (offline, not allowed, a timeout) is "couldn't read it".
			this.live[key] = {
				state: err instanceof CodeApiError && err.status === 404 ? "gone" : "error",
			};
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

	/**
	 * Begin fetching the files a page names, four at a time, so the bundler's reads (which stay in
	 * document order, and so assign the page's budgets in that order) mostly find them done. What
	 * is fetched ahead stays within the page's total bound.
	 */
	#warmUp(
		paths: string[],
		warm: Map<string, Promise<Uint8Array>>,
		run: ReturnType<typeof limiter>,
		signal: AbortSignal
	): void {
		let reserved = 0;
		const reserve = (n: number) => {
			if (reserved + n > PAGE_MAX_BYTES) return false;
			reserved += n;
			return true;
		};
		for (const path of paths) {
			const fetched = run(() => this.#asset(path, PAGE_MAX_BYTES, signal, reserve));
			fetched.catch(() => {}); // the read that asks for it sees the failure
			warm.set(path, fetched);
		}
	}

	/**
	 * One file a page names (ADR 0150 item 2), for the bundler: a file, or a link that stays in
	 * the workspace, no bigger than the room the page has left. The computer's own policy and
	 * deny list answer for what it refuses (the read throws, and the page says it did not load).
	 */
	#pageReader(
		warm: Map<string, Promise<Uint8Array>>,
		signal: AbortSignal,
		readPaths: string[]
	): PageFileReader {
		return async (path, remaining) => {
			const ahead = warm.get(path);
			let bytes: Uint8Array | undefined;
			if (ahead) {
				try {
					bytes = await ahead;
				} catch {
					// Not fetched ahead (over what was reserved, or failed): ask again with the room left.
				}
			}
			bytes ??= await this.#asset(path, remaining, signal);
			if (bytes.length > remaining) throw new PageFileTooLarge();
			readPaths.push(path);
			return bytes;
		};
	}

	/**
	 * A page's file: from the kept copy when its revision is unchanged, else downloaded with the
	 * cap applied to the bytes as they arrive (a link or a stat that lies cannot get past it).
	 * The stat is what names the revision and refuses a folder before anything is downloaded.
	 */
	async #asset(
		path: string,
		cap: number,
		signal: AbortSignal,
		reserve?: (n: number) => boolean
	): Promise<Uint8Array> {
		const { entry } = await statWorkspaceFile(this.#deviceId, this.#workspaceId, path);
		const link = entry.type === "symlink" && entry.symlink && !entry.symlink.escapes;
		if (entry.type !== "file" && !(link && !entry.symlink?.dangling)) {
			throw new CodeApiError("not a file", 404);
		}
		// A link's size is not known before it is read, so its bytes cannot be reserved: it is
		// left to the in-order read, which has the room that is really left.
		if (entry.type === "symlink" && reserve) throw new PageFileTooLarge();
		if (entry.type === "file" && (entry.size > cap || (reserve && !reserve(entry.size)))) {
			throw new PageFileTooLarge();
		}
		const kept = this.#assets.get(path);
		if (kept && entry.revision !== undefined && kept.revision === entry.revision) {
			if (kept.bytes.length > cap) throw new PageFileTooLarge();
			// most recently used last
			this.#assets.delete(path);
			this.#assets.set(path, kept);
			return kept.bytes;
		}
		let bytes: Uint8Array;
		try {
			bytes = new Uint8Array(await fetchWithinCap(this.#downloadUrl(path), cap, signal));
		} catch (err) {
			if (err instanceof OverCapError) throw new PageFileTooLarge();
			throw err;
		}
		if (entry.revision !== undefined) this.#keep(path, entry.revision, bytes);
		return bytes;
	}

	#keep(path: string, revision: string, bytes: Uint8Array) {
		const old = this.#assets.get(path);
		if (old) {
			this.#assetBytes -= old.bytes.length;
			this.#assets.delete(path);
		}
		if (bytes.length > ASSET_CACHE_ENTRY_BYTES) return;
		this.#assets.set(path, { revision, bytes });
		this.#assetBytes += bytes.length;
		for (const [k, v] of this.#assets) {
			if (this.#assetBytes <= ASSET_CACHE_BYTES) break;
			this.#assets.delete(k);
			this.#assetBytes -= v.bytes.length;
		}
	}

	#downloadUrl(path: string): string {
		return workspaceFileDownloadUrl(this.#deviceId, this.#workspaceId, path);
	}

	/** The file's bytes, for Download and an inline image: `files.download` through the chat. */
	async bytes(path: string): Promise<Uint8Array<ArrayBuffer>> {
		// The copy when there is one (ADR 0150 item 3): it is there with the computer offline.
		const copy = this.copies[path];
		const latest = copy?.versions.at(-1);
		const res = await fetch(
			copy && latest ? agentVersionUrl(copy.id, latest.id) : this.#downloadUrl(path)
		);
		if (!res.ok) throw new CodeApiError(await res.text(), res.status);
		return new Uint8Array(await res.arrayBuffer());
	}
}
