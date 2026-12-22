import { PREVIEW_CSP } from "#lib/utils/previewSrcdoc.ts";

/**
 * Pages with their files (ADR 0150 item 2). A page an agent showed names the
 * stylesheets, scripts, images and fonts beside it by relative path, and the
 * preview frame has no network and no origin to resolve them against. This
 * reads those files, in the shown file's folder and below, and inlines them
 * into the one document the panel frames: text as `<style>` / `<script>`,
 * binaries as `data:` URLs, CSS `url()` and `@import` resolved relative to the
 * CSS file that holds them.
 *
 * Pure: the caller passes a reader (the computer's `files.*`, under its policy
 * and deny list), so nothing here knows about the store or the network. The
 * page is parsed with the browser's `DOMParser` (which runs no script) and
 * serialized again, so it needs an environment that has one. The reader is the
 * only way a file is reached, and a reference that is absolute,
 * protocol-relative, a URL, or leaves the page's folder is never passed to it.
 * Confinement is lexical: a link inside the folder that points elsewhere in the
 * workspace is followed (the user can open it in the explorer anyway); the
 * computer's own policy and deny list answer for what it will not read.
 * `fetch` and XHR are not served: they are code, not references, and so are
 * ES-module imports inside a script (`import './x.js'`): those are listed as
 * not loaded, and a page should use one script file or an allowed CDN.
 *
 * Bounded: at most `PAGE_MAX_FILES` files and `PAGE_MAX_BYTES` bytes read per
 * page (a file counts once however often it is named), at most
 * `PAGE_MAX_EMITTED` bytes written into the document (a file named twice is
 * written twice), at most `2 * PAGE_MAX_FILES` read attempts (refused and
 * missing ones count), and a time limit. What is left out is returned, so the
 * panel can say which files did not load. The preview's sandbox and CSP are
 * unchanged and are what holds, not this module.
 */
export const PAGE_MAX_FILES = 64;
export const PAGE_MAX_BYTES = 16 << 20;
/** The most the bundled document may grow by: a file named often is written at each name. */
export const PAGE_MAX_EMITTED = 24 << 20;
/** After this long the rest of the page is left as written. */
export const PAGE_BUNDLE_MS = 15_000;
/** `@import` chains deeper than this are not followed. */
const MAX_IMPORT_DEPTH = 8;

/** Thrown by a reader for a file over the room left: it counts as past the bound, not as refused. */
export class PageFileTooLarge extends Error {
	constructor() {
		super("too large");
		this.name = "PageFileTooLarge";
	}
}

/**
 * Reads one file of the page's tree, by a workspace-relative `/`-separated
 * path, with at most `remaining` bytes of room left in the page's budget. It
 * throws when the file cannot be read (gone, denied by the computer, offline);
 * `PageFileTooLarge` when it is over `remaining`.
 */
export type PageFileReader = (path: string, remaining: number) => Promise<Uint8Array>;

export type NotLoadedReason = "external" | "outside" | "refused" | "limit" | "script";

export interface NotLoaded {
	/** The reference as the page wrote it (without query or fragment), or the path when it is local. */
	ref: string;
	reason: NotLoadedReason;
}

export interface PageBundle {
	/** The page with its files inlined. */
	html: string;
	/** Files read, and their bytes. */
	loaded: number;
	bytes: number;
	/** Bytes written into the document for the files it names. */
	emitted: number;
	notLoaded: NotLoaded[];
}

export interface BundleOptions {
	/**
	 * An HTML deck (slides): the engine is Cerea's and a deck's own scripts are
	 * stripped, so `<script src>` is not read.
	 */
	deck?: boolean;
	maxFiles?: number;
	maxBytes?: number;
	maxEmitted?: number;
	/**
	 * Told, once and before any read, the files the page itself names (not those its stylesheets
	 * name), in document order, at most `maxFiles` of them: a reader may fetch them ahead. Budgets
	 * are still assigned in document order by the reads that follow.
	 */
	prefetch?: (paths: string[]) => void;
	/**
	 * Parses markup into a document. The browser's `DOMParser` by default; the server (share links
	 * of an agent's page, ADR 0150 item 3) passes linkedom's, so the one bundler serves both.
	 */
	parse?: (html: string) => Document;
}

const MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	apng: "image/apng",
	bmp: "image/bmp",
	ico: "image/x-icon",
	svg: "image/svg+xml",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
	eot: "application/vnd.ms-fontobject",
	mp4: "video/mp4",
	webm: "video/webm",
	ogv: "video/ogg",
	mov: "video/quicktime",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	m4a: "audio/mp4",
	flac: "audio/flac",
	vtt: "text/vtt",
	json: "application/json",
	wasm: "application/wasm",
};

function mimeOf(path: string): string {
	const name = path.split("/").pop() ?? "";
	const dot = name.lastIndexOf(".");
	return (dot > 0 && MIME[name.slice(dot + 1).toLowerCase()]) || "application/octet-stream";
}

function base64(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(out);
}

/** The hosts the preview's CSP lets a script or stylesheet come from: not "not loaded". */
function cspHosts(directive: string): string[] {
	const m = new RegExp(`(?:^|;)\\s*${directive}\\s+([^;]*)`).exec(PREVIEW_CSP);
	return (m?.[1] ?? "").split(/\s+/).filter((t) => t.startsWith("https://"));
}
const SCRIPT_HOSTS = cspHosts("script-src");
const STYLE_HOSTS = cspHosts("style-src");

type Context = "script" | "style" | "other";

type Ref =
	| { kind: "ignore" }
	| { kind: "external"; ref: string }
	| { kind: "outside"; ref: string }
	| { kind: "local"; ref: string; path: string };

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/**
 * Where a reference written in the file `fromFile` points, if it stays in the
 * page's tree: `rootDir` (the shown file's folder) and below. Pure and total:
 * the confinement lives here, before any read.
 */
export function resolvePageRef(raw: string, fromFile: string, rootDir: string): Ref {
	const ref = raw.trim();
	if (!ref || ref.startsWith("#")) return { kind: "ignore" };
	if (/^(?:data|blob|about|javascript|mailto|tel):/i.test(ref)) return { kind: "ignore" };
	const bare = ref.split(/[?#]/)[0];
	if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(ref)) return { kind: "external", ref: bare };
	if (ref.includes("\\") || ref.includes("\0")) return { kind: "outside", ref: bare };
	let decoded: string;
	try {
		decoded = decodeURIComponent(bare);
	} catch {
		return { kind: "outside", ref: bare };
	}
	if (!decoded || decoded.includes("\0") || decoded.includes("\\")) {
		return { kind: "outside", ref: bare };
	}
	const stack = dirOf(fromFile).split("/").filter(Boolean);
	for (const seg of decoded.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			if (!stack.pop()) return { kind: "outside", ref: bare };
		} else stack.push(seg);
	}
	const root = rootDir.split("/").filter(Boolean);
	const inTree = stack.length > root.length && root.every((s, i) => stack[i] === s);
	if (!inTree) return { kind: "outside", ref: bare };
	return { kind: "local", ref: bare, path: stack.join("/") };
}

/** One call per page: read what it names and inline it. */
export async function bundlePage(
	html: string,
	pagePath: string,
	read: PageFileReader,
	options: BundleOptions = {}
): Promise<PageBundle> {
	return new Bundler(pagePath, read, options).run(html);
}

/**
 * Names that hold secrets (machine protocol §9.4, and the `.env` family): never
 * asked of the reader, whatever the page says. The computer's deny list is the
 * authority; this is the same check made before the ask, so a page cannot name
 * one at all.
 */
export function isSecretPath(path: string): boolean {
	const segs = path.toLowerCase().split("/").filter(Boolean);
	const name = segs[segs.length - 1] ?? "";
	if (name === ".envrc") return true;
	if (name === ".env") return true;
	if (name.startsWith(".env.") && !/\.(?:example|sample|template)$/.test(name)) return true;
	if (/\.(?:pem|key|p12|pfx|kdbx|tfstate)$/.test(name)) return true;
	if (/^id_(?:rsa|ecdsa|ed25519)/.test(name)) return true;
	if (/^secrets\.y.*ml$/.test(name)) return true;
	if ([".netrc", ".npmrc", ".pypirc", ".git-credentials"].includes(name)) return true;
	const tail = segs.slice(-2).join("/");
	if (tail === ".aws/credentials" || tail === ".docker/config.json") return true;
	return segs.some((s) => s === ".ssh" || s === ".gnupg");
}

/** Relative module specifiers a script names (`import './x.js'`, `import('./x.js')`, `export … from`). */
export function relativeImports(code: string): string[] {
	const found = new Map<string, number>();
	const specifier = `(["'])(\\.{1,2}\\/[^"'\\n]{1,300})\\1`;
	const patterns = [
		new RegExp(`\\bimport\\s*${specifier}`, "g"),
		new RegExp(`\\b(?:import|export)\\b[^;"'\`]{0,300}?\\bfrom\\s*${specifier}`, "g"),
		new RegExp(`\\bimport\\s*\\(\\s*${specifier}`, "g"),
	];
	for (const re of patterns) {
		for (const m of code.matchAll(re)) if (!found.has(m[2])) found.set(m[2], m.index);
	}
	return [...found].sort((a, b) => a[1] - b[1]).map(([spec]) => spec);
}

type Slot = Uint8Array | NotLoadedReason;

const SVG_NS = "http://www.w3.org/2000/svg";

/** A byte count of the data: URL a file of `n` bytes becomes. */
const dataUrlLength = (mime: string, n: number) => 5 + mime.length + 8 + 4 * Math.ceil(n / 3);

class Bundler {
	#files = 0;
	#bytes = 0;
	#emitted = 0;
	#attempts = 0;
	#cache = new Map<string, Slot>();
	#dataCache = new Map<string, string>();
	#notLoaded = new Map<string, NotLoaded>();
	/** Classic `defer` scripts in document order: inlined ones and external ones left as tags. */
	#deferred: HTMLScriptElement[] = [];
	#inlinedDeferred = false;
	#changed = false;
	#root: string;
	#deadline = Date.now() + PAGE_BUNDLE_MS;

	constructor(
		private page: string,
		private read: PageFileReader,
		private options: BundleOptions
	) {
		this.#root = dirOf(page);
	}

	async run(html: string): Promise<PageBundle> {
		const parse =
			this.options.parse ?? ((text: string) => new DOMParser().parseFromString(text, "text/html"));
		let doc = parse(html);
		if (doc.querySelector("noscript")) {
			// The frame runs scripts, so a noscript block never shows. The parser has scripting off
			// and would read one in the head as body content, so it goes before parsing.
			doc = parse(stripNoscript(html));
			this.#changed = true;
		}
		this.options.prefetch?.(this.#named(doc));
		for (const el of Array.from(doc.querySelectorAll("*"))) await this.#element(doc, el);
		let out = html;
		if (this.#changed) {
			if (this.#inlinedDeferred) {
				// Inlined deferred scripts run at the end of the body, so every classic deferred
				// script goes there too, in document order, to keep their relative order.
				for (const script of this.#deferred) {
					script.removeAttribute("defer");
					doc.body.append(script);
				}
			}
			out = serialize(doc);
		}
		return {
			html: out,
			loaded: this.#files,
			bytes: this.#bytes,
			emitted: this.#emitted,
			notLoaded: [...this.#notLoaded.values()],
		};
	}

	/** The local files the page's own markup names, in document order, without a read. */
	#named(doc: Document): string[] {
		const out = new Set<string>();
		const add = (raw: string | null | undefined) => {
			if (!raw) return;
			const r = resolvePageRef(raw, this.page, this.#root);
			if (r.kind === "local" && !isSecretPath(r.path)) out.add(r.path);
		};
		const css = (text: string) => {
			for (const m of text.matchAll(
				/url\(\s*(?:"([^"]{1,2000})"|'([^']{1,2000})'|([^)"'\s][^)\s]{0,2000}))/gi
			)) {
				add(m[1] ?? m[2] ?? m[3]);
			}
			for (const m of text.matchAll(/@import\s+["']([^"']{1,2000})["']/gi)) add(m[1]);
		};
		for (const el of Array.from(doc.querySelectorAll("*"))) {
			const html = el.namespaceURI !== SVG_NS;
			const tag = el.localName;
			if (html && tag === "link") {
				const rel = (el.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
				if (
					rel.includes("stylesheet") &&
					!rel.includes("alternate") &&
					!el.hasAttribute("disabled")
				) {
					add(el.getAttribute("href"));
				}
			} else if (html && tag === "script") {
				if (!this.options.deck) add(el.getAttribute("src"));
			} else if (tag === "style") css(el.textContent ?? "");
			for (const name of (html ? URL_ATTRS[tag] : tag === "image" ? URL_ATTRS.image : undefined) ??
				[]) {
				const value = el.getAttribute(name);
				if (name === "srcset") for (const c of parseSrcset(value ?? "")) add(c.url);
				else add(value);
			}
			const style = el.getAttribute("style");
			if (style) css(style);
		}
		return [...out].slice(0, this.options.maxFiles ?? PAGE_MAX_FILES);
	}

	#skip(ref: string, reason: NotLoadedReason) {
		if (!this.#notLoaded.has(ref)) this.#notLoaded.set(ref, { ref, reason });
	}

	/** Room to write `n` more bytes into the document; takes it when there is. */
	#emit(n: number, ref: string): boolean {
		if (this.#emitted + n > (this.options.maxEmitted ?? PAGE_MAX_EMITTED)) {
			this.#skip(ref, "limit");
			return false;
		}
		this.#emitted += n;
		return true;
	}

	/** The bytes a reference names, or undefined (and noted) when it is not loaded. */
	async #fetch(raw: string, fromFile: string, ctx: Context): Promise<Uint8Array | undefined> {
		const r = resolvePageRef(raw, fromFile, this.#root);
		if (r.kind === "ignore") return undefined;
		if (r.kind === "external") {
			// A CDN the preview's CSP lets a script or stylesheet come from still loads there.
			const hosts = ctx === "script" ? SCRIPT_HOSTS : ctx === "style" ? STYLE_HOSTS : [];
			if (!hosts.some((h) => r.ref.startsWith(`${h}/`) || r.ref === h)) {
				this.#skip(r.ref, "external");
			}
			return undefined;
		}
		if (r.kind === "outside") {
			this.#skip(r.ref, "outside");
			return undefined;
		}
		let slot = this.#cache.get(r.path);
		if (slot === undefined) {
			slot = await this.#load(r.path);
			this.#cache.set(r.path, slot);
		}
		if (typeof slot === "string") {
			this.#skip(r.path, slot);
			return undefined;
		}
		return slot;
	}

	async #load(path: string): Promise<Slot> {
		const max = this.options.maxFiles ?? PAGE_MAX_FILES;
		const room = (this.options.maxBytes ?? PAGE_MAX_BYTES) - this.#bytes;
		if (isSecretPath(path)) return "refused";
		if (this.#files >= max || this.#attempts >= 2 * max || Date.now() > this.#deadline) {
			return "limit";
		}
		this.#attempts++;
		let bytes: Uint8Array;
		try {
			bytes = await this.read(path, room);
		} catch (err) {
			return err instanceof PageFileTooLarge ? "limit" : "refused";
		}
		if (bytes.length > room) return "limit";
		this.#files++;
		this.#bytes += bytes.length;
		return bytes;
	}

	#pathOf(raw: string, fromFile: string): string {
		const r = resolvePageRef(raw, fromFile, this.#root);
		return r.kind === "local" ? r.path : fromFile;
	}

	async #text(raw: string, fromFile: string, ctx: Context) {
		const bytes = await this.#fetch(raw, fromFile, ctx);
		if (!bytes) return undefined;
		const path = this.#pathOf(raw, fromFile);
		if (!this.#emit(bytes.length, path)) return undefined;
		return { text: new TextDecoder().decode(bytes), path };
	}

	async #dataUrl(raw: string, fromFile: string): Promise<string | undefined> {
		const bytes = await this.#fetch(raw, fromFile, "other");
		if (!bytes) return undefined;
		const path = this.#pathOf(raw, fromFile);
		const mime = mimeOf(path);
		if (!this.#emit(dataUrlLength(mime, bytes.length), path)) return undefined;
		let url = this.#dataCache.get(path);
		if (url === undefined) {
			url = `data:${mime};base64,${base64(bytes)}`;
			this.#dataCache.set(path, url);
		}
		return url;
	}

	// --- CSS ---------------------------------------------------------------

	/**
	 * Inline the `url()` and `@import` of a stylesheet, in one linear pass that
	 * knows comments and strings (a `url(` in either is not a reference).
	 */
	async #css(css: string, file: string, chain: string[]): Promise<string> {
		const hoisted: string[] = [];
		const body = await this.#sheet(css, file, chain, hoisted);
		return hoisted.join("") + body;
	}

	/**
	 * `#css` for one sheet. An `@import` left as written (a CDN one the CSP allows) goes into
	 * `hoisted`: it only applies before every rule, and inlined sheets now stand ahead of it.
	 */
	async #sheet(css: string, file: string, chain: string[], hoisted: string[]): Promise<string> {
		const n = css.length;
		let out = "";
		let copied = 0; // css[0, copied) is already in out
		let i = 0;
		const isIdent = (c: string | undefined) => c !== undefined && /[\w-]/.test(c);
		const flush = (to: number) => {
			out += css.slice(copied, to);
			copied = to;
		};
		/** A url() or quoted string at `at` (after "url(" or "@import "): its value and where it ends. */
		const readUrl = (at: number, fn: boolean): { value: string; end: number } | undefined => {
			let j = at;
			while (j < n && /\s/.test(css[j])) j++;
			let value: string;
			if (css[j] === '"' || css[j] === "'") {
				const q = css[j++];
				const start = j;
				while (j < n && css[j] !== q && css[j] !== "\n") j += css[j] === "\\" ? 2 : 1;
				if (css[j] !== q) return undefined;
				value = css.slice(start, j++);
			} else if (fn) {
				const start = j;
				while (j < n && css[j] !== ")" && css[j] !== "\n") j++;
				value = css.slice(start, j).trim();
			} else return undefined;
			if (fn) {
				while (j < n && /\s/.test(css[j])) j++;
				if (css[j] !== ")") return undefined;
				j++;
			}
			return { value, end: j };
		};
		while (i < n) {
			const c = css[i];
			if (c === "/" && css[i + 1] === "*") {
				const close = css.indexOf("*/", i + 2);
				i = close < 0 ? n : close + 2;
			} else if (c === '"' || c === "'") {
				i++;
				while (i < n && css[i] !== c && css[i] !== "\n") i += css[i] === "\\" ? 2 : 1;
				i++;
			} else if (
				(c === "u" || c === "U") &&
				!isIdent(css[i - 1]) &&
				/^url\(/i.test(css.slice(i, i + 4))
			) {
				const got = readUrl(i + 4, true);
				if (!got) {
					i += 4;
					continue;
				}
				const data = await this.#dataUrl(got.value, file);
				if (data) {
					flush(i);
					out += `url("${data}")`;
					copied = got.end;
				}
				i = got.end;
			} else if (c === "@" && /^@import\b/i.test(css.slice(i, i + 8))) {
				let at = i + 7;
				while (at < n && /\s/.test(css[at])) at++;
				const isFn = /^url\(/i.test(css.slice(at, at + 4));
				const got = readUrl(isFn ? at + 4 : at, isFn);
				if (!got) {
					i += 7;
					continue;
				}
				let end = got.end;
				while (end < n && css[end] !== ";" && css[end] !== "{" && css[end] !== "}") end++;
				const cond = css.slice(got.end, end).trim();
				const stop = css[end] === ";" ? end + 1 : end;
				const replaced = await this.#import(got.value, cond, file, chain, hoisted);
				if (replaced !== undefined) {
					flush(i);
					out += replaced;
					copied = stop;
				} else {
					flush(i);
					hoisted.push(`${css.slice(i, end).trim()};`);
					copied = stop;
				}
				i = stop;
			} else i++;
		}
		flush(n);
		return out;
	}

	/** One `@import`: the imported sheet with its conditions as wrappers, or undefined to leave the rule as written. */
	async #import(
		ref: string,
		cond: string,
		file: string,
		chain: string[],
		hoisted: string[]
	): Promise<string | undefined> {
		if (chain.length >= MAX_IMPORT_DEPTH) {
			this.#skip(ref.split(/[?#]/)[0], "refused");
			return undefined;
		}
		const path = this.#pathOf(ref, file);
		if (chain.includes(path)) return ""; // a cycle: the rule is already in
		const got = await this.#text(ref, file, "style");
		if (!got) return undefined;
		let inner = await this.#sheet(got.text, got.path, [...chain, file], hoisted);
		// `layer`, `layer(name)`, `supports(…)` and a media list wrap what the sheet holds.
		let rest = cond;
		const layer = /^layer(?:\(\s*([^)]*?)\s*\))?(?=\s|$)/i.exec(rest);
		if (layer) rest = rest.slice(layer[0].length).trim();
		const supports = /^supports\(((?:[^()]|\([^()]*\))*)\)/i.exec(rest);
		if (supports) rest = rest.slice(supports[0].length).trim();
		if (rest) inner = `@media ${rest}{${inner}}`;
		if (supports) {
			const test = supports[1].trim();
			inner = `@supports ${test.startsWith("(") ? test : `(${test})`}{${inner}}`;
		}
		if (layer) inner = `@layer${layer[1] ? ` ${layer[1]}` : ""}{${inner}}`;
		return inner;
	}

	// --- HTML --------------------------------------------------------------

	async #element(doc: Document, el: Element): Promise<void> {
		const tag = el.localName;
		const html = el.namespaceURI !== SVG_NS;
		if (html && tag === "script") return this.#script(doc, el as HTMLScriptElement);
		if (tag === "style") return this.#style(el);
		if (html && tag === "link") return this.#link(doc, el);
		for (const name of (html ? URL_ATTRS[tag] : tag === "image" ? URL_ATTRS.image : undefined) ??
			[]) {
			const value = el.getAttribute(name);
			if (value === null) continue;
			const next =
				name === "srcset" ? await this.#srcset(value) : await this.#dataUrl(value, this.page);
			if (next !== undefined && next !== value) {
				el.setAttribute(name, next);
				this.#changed = true;
			}
		}
		const style = el.getAttribute("style");
		if (style !== null && /url\(|@import/i.test(style)) {
			const next = await this.#css(style, this.page, []);
			if (next !== style) {
				el.setAttribute("style", next);
				this.#changed = true;
			}
		}
	}

	#imports(code: string, file: string) {
		for (const spec of relativeImports(code)) {
			const r = resolvePageRef(spec, file, this.#root);
			this.#skip(r.kind === "local" ? r.path : spec, "script");
		}
	}

	async #script(doc: Document, el: HTMLScriptElement): Promise<void> {
		const src = el.getAttribute("src");
		if (src === null) {
			if (!this.options.deck) this.#imports(el.textContent ?? "", this.page);
			return;
		}
		if (this.options.deck) {
			// Not read, though a relative one is said not to be loaded; a CDN one is
			// the CSP's business as everywhere.
			const r = resolvePageRef(src, this.page, this.#root);
			if (r.kind !== "ignore") this.#skip(r.kind === "local" ? r.path : r.ref, "script");
			return;
		}
		const isModule = (el.getAttribute("type") ?? "").trim().toLowerCase() === "module";
		const deferred = !isModule && el.hasAttribute("defer");
		const got = await this.#text(src, this.page, "script");
		if (!got) {
			if (deferred) this.#deferred.push(el);
			return;
		}
		this.#imports(got.text, got.path);
		const next = doc.createElement("script");
		for (const attr of Array.from(el.attributes)) {
			if (
				!["src", "integrity", "crossorigin", "defer", "async"].includes(attr.name.toLowerCase())
			) {
				next.setAttribute(attr.name, attr.value);
			}
		}
		// Only a closing script tag can end the inline script early.
		let text = got.text.replace(/<\/script/gi, "<\\/script");
		// Left alone, `<!--` then `<script` in a script puts the parser in the double-escaped state,
		// where the real closing tag no longer ends it. `\x3C` reads the same in a string, a
		// template and a regular expression.
		if (/<!--/.test(text) && /<script[\s/>]/i.test(text)) text = text.replace(/<!--/g, "\\x3C!--");
		next.textContent = text;
		// An external script with defer runs after the document is parsed; inline, it would run
		// where it stands, so it moves to the end of the page. Modules are deferred already.
		this.#changed = true;
		if (deferred) {
			this.#inlinedDeferred = true;
			this.#deferred.push(next);
			el.remove();
		} else el.replaceWith(next);
	}

	async #style(el: Element): Promise<void> {
		const css = el.textContent ?? "";
		if (!/url\(|@import/i.test(css)) return;
		const next = await this.#css(css, this.page, []);
		if (next === css) return;
		el.textContent = next.replace(/<\/style/gi, "<\\/style");
		this.#changed = true;
	}

	async #link(doc: Document, el: Element): Promise<void> {
		const rel = (el.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
		const href = el.getAttribute("href");
		// An alternate or disabled sheet is not applied until something turns it on.
		if (href === null || !rel.includes("stylesheet") || rel.includes("alternate")) return;
		if (el.hasAttribute("disabled")) return;
		const got = await this.#text(href, this.page, "style");
		if (!got) return;
		const css = (await this.#css(got.text, got.path, [])).replace(/<\/style/gi, "<\\/style");
		const style = doc.createElement("style");
		const media = el.getAttribute("media");
		if (media) style.setAttribute("media", media);
		style.textContent = css;
		el.replaceWith(style);
		this.#changed = true;
	}

	async #srcset(value: string): Promise<string> {
		const out: string[] = [];
		for (const c of parseSrcset(value)) {
			const data = await this.#dataUrl(c.url, this.page);
			out.push(`${data ?? c.url}${c.descriptor ? ` ${c.descriptor}` : ""}`);
		}
		return out.join(", ");
	}
}

/** The markup without its `<noscript>` blocks, leaving comments, scripts and styles as they are. */
function stripNoscript(html: string): string {
	return html.replace(
		/<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>|<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi,
		(m) => (/^<noscript/i.test(m) ? "" : m)
	);
}

/** The document as text: its doctype (if it had one), comments and root, as the parser saw them. */
function serialize(doc: Document): string {
	let out = "";
	for (const node of Array.from(doc.childNodes)) {
		// Node types by number, so this needs no `Node` global (the server has none).
		if (node.nodeType === 10) {
			const type = node as DocumentType;
			out += `<!DOCTYPE ${type.name}${type.publicId ? ` PUBLIC "${type.publicId}"` : ""}${
				type.systemId ? `${type.publicId ? "" : " SYSTEM"} "${type.systemId}"` : ""
			}>`;
		} else if (node.nodeType === 8) out += `<!--${(node as Comment).data}-->`;
		else if (node.nodeType === 1) out += (node as Element).outerHTML;
	}
	return out;
}

const URL_ATTRS: Record<string, string[]> = {
	img: ["src", "srcset"],
	source: ["src", "srcset"],
	video: ["src", "poster"],
	audio: ["src"],
	track: ["src"],
	input: ["src"],
	image: ["href", "xlink:href"],
};

/** A `srcset` value as its candidates (the URL may hold a comma, as a data: URL does). */
export function parseSrcset(value: string): { url: string; descriptor: string }[] {
	const out: { url: string; descriptor: string }[] = [];
	let i = 0;
	const n = value.length;
	while (i < n) {
		while (i < n && /[\s,]/.test(value[i])) i++;
		if (i >= n) break;
		let j = i;
		while (j < n && !/\s/.test(value[j])) j++;
		let url = value.slice(i, j);
		i = j;
		let descriptor = "";
		if (url.endsWith(",")) url = url.replace(/,+$/, "");
		else {
			let depth = 0;
			j = i;
			while (j < n && !(value[j] === "," && depth === 0)) {
				if (value[j] === "(") depth++;
				else if (value[j] === ")") depth = Math.max(0, depth - 1);
				j++;
			}
			descriptor = value.slice(i, j).trim();
			i = j + 1;
		}
		if (url) out.push({ url, descriptor });
	}
	return out;
}

/**
 * The not-loaded list as the panel words it: the first few names, and how many
 * more. One name per reference, however often the page names it.
 */
export function summarizeNotLoaded(
	refs: readonly string[],
	max = 4
): { files: string; more: number } {
	const names = [...new Set(refs.map((r) => (r.length > 60 ? `${r.slice(0, 59)}…` : r)))];
	return { files: names.slice(0, max).join(", "), more: Math.max(0, names.length - max) };
}
