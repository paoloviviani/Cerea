/**
 * A fake browser runtime for tests: the contract (`contract.ts`) over a scripted page model, in
 * process. It stands in for the engine on a user's machine, so the loop, the approvals and the
 * downloads are tested end to end without a browser.
 *
 * It behaves like the real runtime where the contract says so: refs are stable, `diff` reports
 * only what changed since the last snapshot (a full snapshot after navigation), `act` stops at
 * the first failure, and **a commit-class action without a grant matching it exactly is refused**
 * (the runtime's own half of ADR 0116 §4, using the same classifier and digest as Cerea).
 *
 * `asRuntimeCall()` serves the same behaviour at the wire level (JSON text, MCP image blocks), so
 * `McpBrowserRuntime` is tested against it too.
 */

import {
	type ActResult,
	type ActionResult,
	type ApprovalGrant,
	type BrowserAction,
	type BrowserRuntime,
	type Diff,
	type DownloadResult,
	type EndTaskResult,
	type ExtractRequest,
	type QueryRequest,
	type QueryResult,
	type ScreenshotOptions,
	type ExtractResult,
	type ResumeResult,
	type OpenRequest,
	type OpenResult,
	type TabsResult,
	type RuntimeToolName,
	type ScreenshotResult,
	type Snapshot,
	type SnapshotElement,
	BrowserRuntimeError,
	browserActionSchema,
	extractRequestSchema,
	fileReadRequestSchema,
	fileWriteRequestSchema,
	type FileChunk,
	type FileReadRequest,
	type FileWriteRequest,
	type FileWriteResult,
} from "./contract";
import { createHash, randomBytes } from "node:crypto";
import { actionDigest, classifyAction } from "./classifier";
import { verifyGrant } from "./grants";

function originOf(url: string): string {
	try {
		const u = new URL(url);
		return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "";
	} catch {
		return "";
	}
}
import type { RuntimeCall } from "./runtimeClient";

export interface FakeEffect {
	/** Navigate to the page with this id. */
	goto?: string;
	/** Offer a file for download. */
	download?: { name: string; mime?: string; content: string | Buffer };
	/** Add elements to the page. */
	reveal?: FakeElement[];
	/** Show these elements if they are not on the page, take them away if they are (a menu button). */
	toggle?: FakeElement[];
	/** Show a line of text on the page (a toast): the next diff lists it as added text. */
	toast?: string;
	/** Fail with this message. */
	fail?: string;
}

export type FakeElement = SnapshotElement & { onClick?: FakeEffect; onFill?: FakeEffect };

export interface FakePage {
	id: string;
	url: string;
	title: string;
	elements: FakeElement[];
	/** What `extract` returns on this page. */
	extract?: ExtractResult;
	/** What `query` answers for a selector. */
	query?: (selector: string) => QueryResult;
	/** A page the user opened themselves: `tabs()` lists it, `use_tab` adopts it. */
	userTab?: boolean;
	/** A bot check on this page: snapshot and diff carry it, and `act` refuses until it is solved. */
	challenge?: { kind: string };
	/** The page refuses an anonymous automated browser: snapshot and diff say so (it never blocks `act`). */
	blocked?: { kind: string; hint: string };
}

/** The device key the fake runtime verifies grants with. */
export const FAKE_BROWSER_KEY = Buffer.alloc(32, 7);

/** A 1x1 PNG. */
export const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function renderElement(el: SnapshotElement): string {
	const bits = [`[${el.ref}]`, el.role, el.name ? `"${el.name}"` : ""];
	if (el.value) bits.push(`= "${el.value}"`);
	return bits.filter(Boolean).join(" ");
}

export class FakeBrowserRuntime implements BrowserRuntime {
	/** Every protocol call, in order, for assertions. */
	readonly calls: Array<{ tool: RuntimeToolName; args: Record<string, unknown> }> = [];
	/** Actions the fake really performed (not refused). */
	readonly performed: BrowserAction[] = [];
	/** Files an approved upload put into a field: the ref, the name and the bytes the runtime got. */
	readonly uploaded: Array<{ ref: string; name: string; bytes: Buffer }> = [];
	/**
	 * The file chunks that crossed (ADR 0133), in order: `read` and `write` with the sizes of the
	 * chunk (bytes, not base64), so a test sees that nothing travelled whole.
	 */
	readonly chunks: Array<{
		tool: "file_read" | "file_write";
		id: string;
		offset: number;
		length: number;
	}> = [];
	/** Downloads listed and not yet read to the end, by id. */
	private readonly heldDownloads = new Map<string, Buffer>();
	/** Uploads being staged, by id. */
	private readonly staged = new Map<
		string,
		{
			name: string;
			size: number;
			sha256: string;
			parts: Buffer[];
			received: number;
			complete: boolean;
		}
	>();
	/** How many times the task was ended, and keepalives sent. */
	ended = 0;
	pings = 0;
	/** Make the next call of a tool throw (a runtime that went away). */
	failNext: Partial<Record<RuntimeToolName, Error>> = {};

	private readonly pages = new Map<string, FakePage>();
	private currentId: string;
	private baseline = new Map<string, string>();
	private baselineText = new Set<string>();
	private baselineUrl = "";
	/** Text lines the page shows besides its elements (toasts), by page id. */
	private readonly texts = new Map<string, string[]>();
	private captured: Array<{
		name: string;
		mime: string;
		content: Buffer;
		actionIndex: number;
		grantId?: string;
	}> = [];
	private current: FakePage;
	private readonly adopted = new Set<string>();
	/** The page `end_task({keep})` left open, by token; `resume` finds it again. */
	private keptPages = new Map<
		string,
		{ id: string; title: string; url: string; lent?: { origin: string } }
	>();
	private keptCount = 0;
	private readonly spent = new Set<string>();
	private openedCount = 0;

	constructor(
		pages: FakePage[],
		start?: string,
		private readonly options: {
			key?: Buffer;
			now?: () => number;
			/** Like the real runtime: a grant whose id is not `site:` is spent by its first use. */
			spendGrants?: boolean;
		} = {}
	) {
		for (const page of pages) {
			this.pages.set(page.id, {
				...page,
				elements: page.elements.map((e) => ({ ...e })),
			});
		}
		this.currentId = start ?? pages[0].id;
		const first = this.pages.get(this.currentId);
		if (!first) throw new Error(`No such page ${this.currentId}`);
		this.current = first;
	}

	get url(): string {
		return this.current.url;
	}

	private record(tool: RuntimeToolName, args: Record<string, unknown>): void {
		this.calls.push({ tool, args });
		const failure = this.failNext[tool];
		if (failure) {
			delete this.failNext[tool];
			throw failure;
		}
	}

	private strip(el: FakeElement): SnapshotElement {
		const { onClick: _onClick, onFill: _onFill, ...rest } = el;
		void _onClick;
		void _onFill;
		return rest;
	}

	private fingerprint(el: SnapshotElement): string {
		return JSON.stringify([el.role, el.name, el.value ?? "", el.disabled ?? false]);
	}

	private take(): Snapshot {
		const elements = this.current.elements.map((e) => this.strip(e));
		this.baseline = new Map(elements.map((e) => [e.ref, this.fingerprint(e)]));
		this.baselineText = new Set(this.texts.get(this.currentId) ?? []);
		this.baselineUrl = this.current.url;
		return {
			url: this.current.url,
			title: this.current.title,
			text: [
				...elements.map(renderElement),
				...(this.texts.get(this.currentId) ?? []).map((t) => `text "${t}"`),
			].join("\n"),
			elements,
			...(this.current.challenge ? { challenge: this.current.challenge } : {}),
			...(this.current.blocked ? { blocked: this.current.blocked } : {}),
		};
	}

	/**
	 * The browser starts over for a second task on the same runtime: the current page is a blank
	 * one again. The spent grant ids are kept, as they are in the real runtime across tasks, so a
	 * grant id that is reused across tasks is refused as "already used".
	 */
	resetToBlank(blankId = "blank"): void {
		const page = this.pages.get(blankId);
		if (!page) throw new Error(`No such page ${blankId}`);
		this.currentId = blankId;
		this.current = page;
		this.baseline = new Map();
		this.baselineUrl = "";
	}

	/** A bot check appears on the current page (tests). */
	raiseChallenge(kind: string): void {
		this.current.challenge = { kind };
	}

	/** The current page refuses an anonymous automated browser (tests). */
	raiseBlocked(kind: string, hint: string): void {
		this.current.blocked = { kind, hint };
	}

	/** The title of a page changes under the user (tests). */
	retitle(id: string, title: string): void {
		const page = this.pages.get(id);
		if (page) page.title = title;
	}

	/** The user solved the check in the window. */
	solveChallenge(): void {
		delete this.current.challenge;
	}

	async snapshot(): Promise<Snapshot> {
		this.record("snapshot", {});
		return this.take();
	}

	async diff(): Promise<Diff> {
		this.record("diff", {});
		if (this.baselineUrl !== this.current.url) {
			const snapshot = this.take();
			return {
				url: snapshot.url,
				title: snapshot.title,
				navigated: true,
				added: [],
				changed: [],
				removed: [],
				text: snapshot.text,
				snapshot,
				...(this.current.challenge ? { challenge: this.current.challenge } : {}),
				...(this.current.blocked ? { blocked: this.current.blocked } : {}),
			};
		}
		const now = this.current.elements.map((e) => this.strip(e));
		const added = now.filter((e) => !this.baseline.has(e.ref));
		const changed = now.filter(
			(e) => this.baseline.has(e.ref) && this.baseline.get(e.ref) !== this.fingerprint(e)
		);
		const refs = new Set(now.map((e) => e.ref));
		const removed = [...this.baseline.keys()].filter((ref) => !refs.has(ref));
		this.baseline = new Map(now.map((e) => [e.ref, this.fingerprint(e)]));
		const nowText = this.texts.get(this.currentId) ?? [];
		const addedText = nowText.filter((t) => !this.baselineText.has(t));
		this.baselineText = new Set(nowText);
		const lines = [
			...added.map((e) => `+ ${renderElement(e)}`),
			...changed.map((e) => `~ ${renderElement(e)}`),
			...removed.map((ref) => `- [${ref}]`),
			...addedText.map((t) => `+ text "${t}"`),
		];
		return {
			url: this.current.url,
			title: this.current.title,
			navigated: false,
			added,
			changed,
			removed,
			text: lines.length > 0 ? lines.join("\n") : "(no change)",
			...(this.current.challenge ? { challenge: this.current.challenge } : {}),
			...(this.current.blocked ? { blocked: this.current.blocked } : {}),
		};
	}

	async act(actions: BrowserAction[], approvals?: ApprovalGrant[]): Promise<ActResult> {
		this.record("act", { actions, ...(approvals ? { approvals } : {}) });
		const results: ActionResult[] = [];
		const downloads: Array<{
			name: string;
			mime?: string;
			actionIndex: number;
			grantId?: string;
		}> = [];
		for (let index = 0; index < actions.length; index += 1) {
			const action = actions[index];
			const element =
				"ref" in action && action.ref
					? this.current.elements.find((e) => e.ref === action.ref)
					: undefined;
			if ("ref" in action && action.ref && !element) {
				results.push({ ok: false, error: `No element with ref ${action.ref} on this page.` });
				break;
			}
			if (this.current.challenge) {
				results.push({ ok: false, refused: "challenge", error: "a verification is on the page" });
				break;
			}
			const tabPage = action.type === "use_tab" ? this.pages.get(action.tab) : undefined;
			if (action.type === "use_tab" && !tabPage) {
				results.push({ ok: false, error: `No tab ${action.tab}.` });
				break;
			}
			const ctx = {
				element: element ? this.strip(element) : undefined,
				currentUrl: this.current.url,
				...(tabPage ? { tab: { id: tabPage.id, url: tabPage.url, title: tabPage.title } } : {}),
			};
			// The runtime's own refusals: a non-web address, and a commit without a valid grant.
			if (
				action.type === "navigate" &&
				!/^https?:\/\//i.test(action.url) &&
				action.url !== "about:blank"
			) {
				results.push({ ok: false, refused: "scheme_refused", error: "address not allowed" });
				break;
			}
			const grant = approvals?.find((a) => a.index === index);
			if (classifyAction(action, ctx).class === "commit") {
				if (!grant) {
					results.push({ ok: false, refused: "approval_required", error: "approval required" });
					break;
				}
				const checked = verifyGrant(
					this.options.key ?? FAKE_BROWSER_KEY,
					grant,
					this.options.now?.() ?? Date.now()
				);
				if (checked === "expired") {
					results.push({ ok: false, refused: "approval_expired", error: "approval expired" });
					break;
				}
				if (checked === "bad" || grant.digest !== actionDigest(action, ctx)) {
					results.push({
						ok: false,
						refused: "approval_mismatch",
						error: "approval does not match",
					});
					break;
				}
				if (this.options.spendGrants && !grant.id.startsWith("site:")) {
					if (this.spent.has(grant.id)) {
						results.push({
							ok: false,
							refused: "approval_mismatch",
							error: "This approval was already used for an earlier action.",
						});
						break;
					}
					this.spent.add(grant.id);
				}
			}
			const outcome = this.perform(action, element, downloads, index, grant?.id);
			results.push(outcome);
			if (!outcome.ok) break;
			this.performed.push(action);
		}
		return {
			results,
			url: this.current.url,
			title: this.current.title,
			...(downloads.length > 0 ? { downloads } : {}),
		};
	}

	private perform(
		action: BrowserAction,
		element: FakeElement | undefined,
		downloads: Array<{ name: string; mime?: string; actionIndex: number; grantId?: string }>,
		index: number,
		grantId: string | undefined
	): ActionResult {
		switch (action.type) {
			case "click": {
				const effect = element?.onClick;
				if (element?.disabled) return { ok: false, error: `${element.name} is disabled.` };
				if (effect?.fail) return { ok: false, error: effect.fail };
				if (effect?.reveal) this.current.elements.push(...effect.reveal.map((e) => ({ ...e })));
				if (effect?.toggle) {
					const refs = new Set(effect.toggle.map((e) => e.ref));
					if (this.current.elements.some((e) => refs.has(e.ref)))
						this.current.elements = this.current.elements.filter((e) => !refs.has(e.ref));
					else this.current.elements.push(...effect.toggle.map((e) => ({ ...e })));
				}
				if (effect?.toast)
					this.texts.set(this.currentId, [...(this.texts.get(this.currentId) ?? []), effect.toast]);
				if (effect?.download) {
					const content = Buffer.from(effect.download.content);
					this.captured.push({
						name: effect.download.name,
						mime: effect.download.mime ?? "application/octet-stream",
						content,
						actionIndex: index,
						grantId,
					});
					downloads.push({
						name: effect.download.name,
						mime: effect.download.mime,
						actionIndex: index,
						grantId,
					});
				}
				if (effect?.goto) return this.goto(effect.goto, "clicked");
				return { ok: true, outcome: "clicked" };
			}
			case "fill":
				if (element?.onFill?.reveal)
					this.current.elements.push(...element.onFill.reveal.map((e) => ({ ...e })));
				if (element) element.value = element.inputType === "password" ? undefined : action.text;
				return { ok: true, outcome: `typed ${action.text.length} characters` };
			case "select":
				if (element) element.value = action.value;
				return { ok: true, outcome: `chose ${action.value}` };
			case "press":
				return { ok: true, outcome: `pressed ${action.key}` };
			case "scroll":
				return { ok: true, outcome: `scrolled ${action.direction}` };
			case "wait_for":
				return { ok: true, outcome: "waited" };
			case "upload": {
				// What a runtime does: the bytes it got must be the bytes the approval named.
				const staged = action.attach?.fileId ? this.staged.get(action.attach.fileId) : undefined;
				const bytes = action.attach?.base64
					? Buffer.from(action.attach.base64, "base64")
					: staged?.complete
						? Buffer.concat(staged.parts)
						: undefined;
				if (!action.attach || !bytes)
					return { ok: false, error: "No file was sent with the upload." };
				if (
					bytes.byteLength !== action.attach.size ||
					createHash("sha256").update(bytes).digest("hex") !== action.attach.sha256
				) {
					return { ok: false, error: "The file does not match the approval." };
				}
				this.uploaded.push({ ref: action.ref, name: action.attach.name, bytes });
				return { ok: true, outcome: `chose ${action.attach.name}` };
			}
			case "use_tab":
				this.adopted.add(action.tab);
				return this.goto(action.tab, "using your tab");
			case "navigate": {
				const page = [...this.pages.values()].find((p) => p.url === action.url);
				if (!page) return { ok: false, error: `Could not load ${action.url}.` };
				// A tab the user lent is the same tab after Cerea navigates it: it stays lent.
				const wasLent = this.adopted.has(this.currentId);
				const moved = this.goto(page.id, "navigated");
				if (wasLent && moved.ok) this.adopted.add(page.id);
				return moved;
			}
		}
	}

	private goto(id: string, outcome: string): ActionResult {
		const page = this.pages.get(id);
		if (!page) return { ok: false, error: `No such page ${id}.` };
		this.currentId = id;
		this.current = page;
		return { ok: true, outcome };
	}

	async extract(request: ExtractRequest): Promise<ExtractResult> {
		this.record("extract", { ...request });
		return this.current.extract ?? { tables: [], lists: [] };
	}

	async query(request: QueryRequest): Promise<QueryResult> {
		this.record("query", { ...request });
		return this.current.query?.(request.selector) ?? { matches: [], total: 0 };
	}

	async screenshot(
		ref?: string,
		_signal?: AbortSignal,
		options?: ScreenshotOptions
	): Promise<ScreenshotResult> {
		this.record("screenshot", {
			...(ref ? { ref } : {}),
			...(options?.marks ? { marks: true } : {}),
			...(options?.maxWidth ? { maxWidth: options.maxWidth } : {}),
		});
		if (ref && !this.current.elements.some((e) => e.ref === ref)) {
			throw new BrowserRuntimeError(`No element with ref ${ref}.`, "tool");
		}
		return { mime: "image/png", base64: TINY_PNG_BASE64 };
	}

	async download(): Promise<DownloadResult> {
		this.record("download", {});
		const files = this.captured.map((file) => {
			const id = randomBytes(16).toString("hex");
			this.heldDownloads.set(id, file.content);
			return {
				name: file.name,
				mime: file.mime,
				size: file.content.byteLength,
				id,
				sha256: createHash("sha256").update(file.content).digest("hex"),
				actionIndex: file.actionIndex,
				...(file.grantId ? { grantId: file.grantId } : {}),
			};
		});
		this.captured = [];
		return { files };
	}

	async fileRead(request: FileReadRequest): Promise<FileChunk> {
		const bytes = this.heldDownloads.get(request.id);
		if (!bytes) throw new BrowserRuntimeError("No such file.", "tool");
		const part = bytes.subarray(request.offset, request.offset + request.length);
		this.chunks.push({
			tool: "file_read",
			id: request.id,
			offset: request.offset,
			length: part.length,
		});
		const eof = request.offset + part.length >= bytes.length;
		if (eof) this.heldDownloads.delete(request.id);
		return { id: request.id, offset: request.offset, base64: part.toString("base64"), eof };
	}

	async fileWrite(request: FileWriteRequest): Promise<FileWriteResult> {
		let entry = this.staged.get(request.id);
		if (!entry) {
			entry = {
				name: request.name,
				size: request.size,
				sha256: request.sha256,
				parts: [],
				received: 0,
				complete: false,
			};
			this.staged.set(request.id, entry);
		}
		if (request.offset !== entry.received) {
			throw new BrowserRuntimeError("The chunk is out of order.", "tool");
		}
		const part = Buffer.from(request.data, "base64");
		this.chunks.push({
			tool: "file_write",
			id: request.id,
			offset: request.offset,
			length: part.length,
		});
		entry.parts.push(part);
		entry.received += part.length;
		if (entry.received >= entry.size) {
			entry.complete =
				createHash("sha256").update(Buffer.concat(entry.parts)).digest("hex") === entry.sha256;
			if (!entry.complete) {
				this.staged.delete(request.id);
				throw new BrowserRuntimeError("The file does not match its sha256.", "tool");
			}
		}
		return { id: request.id, received: entry.received, complete: entry.complete };
	}

	async tabs(options?: { deny?: string[] }): Promise<TabsResult> {
		this.record("tabs", options?.deny ? { deny: options.deny } : {});
		return {
			tabs: [...this.pages.values()]
				.filter((p) => p.userTab || p.id === this.currentId)
				.map((p) => ({
					id: p.id,
					title: p.title,
					url: p.url,
					mine: !p.userTab || this.adopted.has(p.id),
				})),
		};
	}

	/** Who is driving (tests flip it with `takeOver` and `handBack`). */
	private driver: "agent" | "user" = "agent";
	private waiters: Array<() => void> = [];
	/** The calls the fake held while the user drove, in order: nothing runs until hand-back. */
	held: string[] = [];
	takeOver(): void {
		this.driver = "user";
	}
	handBack(): void {
		this.driver = "agent";
		for (const w of this.waiters.splice(0)) w();
	}
	async control(request?: { wait?: boolean }): Promise<{ state: "agent" | "user" }> {
		this.record("control", request?.wait ? { wait: true } : {});
		if (request?.wait && this.driver === "user") {
			await new Promise<void>((resolve) => {
				this.waiters.push(resolve);
				setTimeout(resolve, 10).unref?.();
			});
		}
		return { state: this.driver };
	}

	async resume(token: string): Promise<ResumeResult> {
		this.record("resume", { token });
		const kept = this.keptPages.get(token);
		const page = kept ? this.pages.get(kept.id) : undefined;
		if (!kept || !page) throw new BrowserRuntimeError("That page is no longer open.", "tool");
		this.keptPages.delete(token);
		if (kept.lent) {
			// A lent tab moves freely on its site (a multi-step form), but not off it.
			if (originOf(page.url) !== kept.lent.origin || kept.lent.origin === "") {
				return { refused: "page_changed", title: page.title, url: page.url };
			}
			this.goto(page.id, "resumed");
			this.adopted.add(page.id);
			return { id: page.id, title: page.title, url: page.url, changed: false, lent: true };
		}
		this.goto(page.id, "resumed");
		const changed = page.url !== kept.url || page.title !== kept.title;
		return {
			id: page.id,
			title: page.title,
			url: page.url,
			changed,
			...(changed ? { was: { title: kept.title, url: kept.url } } : {}),
		};
	}

	async open(request?: OpenRequest): Promise<OpenResult> {
		this.record("open", {
			...(request?.url ? { url: request.url } : {}),
			...(request?.deny ? { deny: request.deny } : {}),
		});
		const raw = request?.url?.trim() || "about:blank";
		let url: string;
		try {
			const parsed = new URL(raw);
			const ok =
				parsed.protocol === "http:" || parsed.protocol === "https:" || raw === "about:blank";
			if (!ok) throw new Error("scheme");
			url = raw === "about:blank" ? raw : parsed.toString();
		} catch {
			throw new BrowserRuntimeError(
				"Only http and https addresses can be opened (about:blank too).",
				"tool"
			);
		}
		this.openedCount += 1;
		const id = `opened-${this.openedCount}`;
		const known = [...this.pages.values()].find((p) => p.url === url);
		const page = {
			id,
			url,
			title: known?.title ?? (url === "about:blank" ? "" : new URL(url).hostname),
			elements: known ? known.elements.map((e) => ({ ...e })) : [],
			userTab: true,
		};
		this.pages.set(id, page);
		this.keptCount += 1;
		const token = `kept-token-${this.keptCount}`;
		this.keptPages.set(token, { id, title: page.title, url: page.url });
		return { token, id, title: page.title, url: page.url };
	}

	async endTask(options?: { keep?: boolean }): Promise<EndTaskResult> {
		this.record("end_task", options?.keep ? { keep: true } : {});
		this.ended += 1;
		const adoptedBefore = new Set(this.adopted);
		this.adopted.clear();
		if (!options?.keep) return { closed: true };
		this.keptCount += 1;
		const token = `kept-token-${this.keptCount}`;
		const page = { id: this.current.id, title: this.current.title, url: this.current.url };
		if (adoptedBefore.has(page.id)) {
			const origin = originOf(page.url);
			this.keptPages.set(token, { ...page, lent: { origin } });
			return { closed: false, kept: { token, ...page, lent: true, origin } };
		}
		this.keptPages.set(token, page);
		return { closed: false, kept: { token, ...page } };
	}

	async keepAlive(): Promise<void> {
		this.pings += 1;
	}

	/** The same runtime at the wire level: what an MCP server would answer, for `McpBrowserRuntime`. */
	asRuntimeCall(): RuntimeCall {
		return async (tool, args) => {
			const json = (value: unknown) => ({
				text: JSON.stringify(value),
				isError: false as const,
			});
			try {
				switch (tool) {
					case "snapshot":
						return json(await this.snapshot());
					case "diff":
						return json(await this.diff());
					case "act": {
						const actions = (args.actions as unknown[]).map((a) => browserActionSchema.parse(a));
						return json(await this.act(actions, args.approvals as ApprovalGrant[] | undefined));
					}
					case "extract":
						return json(await this.extract(extractRequestSchema.parse(args)));
					case "query":
						return json(await this.query({ selector: String(args.selector ?? "") }));
					case "screenshot": {
						const shot = await this.screenshot(args.ref as string | undefined);
						return {
							text: "",
							isError: false,
							content: [{ type: "image", data: shot.base64, mimeType: shot.mime }],
						};
					}
					case "download":
						return json(await this.download());
					case "file_read":
						return json(await this.fileRead(fileReadRequestSchema.parse(args)));
					case "file_write":
						return json(await this.fileWrite(fileWriteRequestSchema.parse(args)));
					case "tabs":
						return json(await this.tabs(args.deny ? { deny: args.deny as string[] } : undefined));
					case "resume":
						return json(await this.resume(String(args.token ?? "")));
					case "control":
						return json(await this.control({ wait: args.wait === true }));
					case "open":
						return json(
							await this.open({
								...(typeof args.url === "string" ? { url: args.url } : {}),
								...(Array.isArray(args.deny) ? { deny: args.deny as string[] } : {}),
							})
						);
					case "end_task":
						return json(await this.endTask(args.keep === true ? { keep: true } : undefined));
				}
			} catch (err) {
				return { text: err instanceof Error ? err.message : String(err), isError: true };
			}
		};
	}
}
