/**
 * Whether a text holds a link's address. Nothing is read out of the text: each link is searched for
 * in it and the characters around a hit are checked, so no guess is needed about where an address
 * ends in CSV, CJK text, HTML and so on. Texts come from outside (pages, connectors): every pattern
 * here is linear, and a large text is searched in slices with a pause between them.
 */
import { domainToUnicode } from "node:url";
import { TRACKING } from "#lib/utils/linkKey.ts";

const CHUNK = 1 << 20;
/** Longer than the longest needle, also percent-encoded. */
const OVERLAP = 16_000;
const MAX_NEEDLE = 2_000;

export interface Probe {
	/** The link this stands for. */
	key: string;
	needle: string;
	/** What may stand before a hit: a host name, a paper's or a video's id, a DOI, a relative address. */
	before: "host" | "id" | "doi" | "relative";
	/** A bare site address: any page of the site will do. */
	anyPage?: boolean;
}

// An escape starts a run of backslashes once, so that a long run is read once.
const UNICODE_ESCAPE = /(?<!\\)\\+u([0-9a-fA-F]{4})/g;
const SPACE_ESCAPE = /(?<!\\)\\+[nrt]/g;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const ENTITY = /&(?:(amp|lt|gt|quot|apos)|#(\d{1,6})|#[xX]([0-9a-fA-F]{1,5}));/g;
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
/** One valid UTF-8 sequence, percent-encoded. */
const ENCODED = new RegExp(
	[
		"%[0-7][0-9a-f]",
		"%(?:c[2-9a-f]|d[0-9a-f])%[89ab][0-9a-f]",
		"%e0%[ab][0-9a-f]%[89ab][0-9a-f]",
		"%(?:e[1-9a-c]|e[ef])(?:%[89ab][0-9a-f]){2}",
		"%ed%[89][0-9a-f]%[89ab][0-9a-f]",
		"%f0%[9ab][0-9a-f](?:%[89ab][0-9a-f]){2}",
		"%f[1-3](?:%[89ab][0-9a-f]){3}",
		"%f4%8[0-9a-f](?:%[89ab][0-9a-f]){2}",
	].join("|"),
	"gi"
);
const ZERO_WIDTH = /[\u00AD\u200B-\u200D\u2060\uFEFF]/g;
/** Ordering a very long run of accents takes quadratic time: such a text is left as it is. */
const ACCENT_RUN = /\p{M}{64}/u;

/** A query, up to what surely ends it. Each `?` starts one, so that each is read once. */
const QUERY = /\?[^\s"'<>`#?]*/g;
const PARAMETER_NAME = /^[a-z0-9_-]*/i;
const PARAMETER_VALUE = /^(?:=[a-z0-9\-._~%+*!:@/$=]*)?/i;
/** A path from its first `/`. */
const PATH = /\/[^\s"'<>`?#]*/g;
/** `.` or `..`, and what a CSV row or CJK text glues to it. */
const DOT_SEGMENT = /^(\.\.?)($|[,)\]}|\u0080-\uffff].*)/;

/**
 * A query without tracking or empty parameters, as `linkKey` leaves it. What follows a tracking
 * value in the same piece, such as the next field of a CSV row, stays.
 */
function canonicalQuery(query: string): string {
	let out = "";
	let kept = 0;
	for (const piece of query.slice(1).split("&")) {
		const name = PARAMETER_NAME.exec(piece)?.[0] ?? "";
		if (TRACKING.test(name)) {
			const rest = piece.slice(name.length);
			out += rest.slice(PARAMETER_VALUE.exec(rest)?.[0].length ?? 0);
		} else if (piece) {
			out += `${kept ? "&" : "?"}${piece}`;
			kept += 1;
		}
	}
	return out;
}

/** `.` and `..` resolved, as a URL parser does. */
function withoutDotSegments(path: string): string {
	if (!path.includes("/.")) return path;
	const out = [""];
	for (const part of path.split("/").slice(1)) {
		const [, dots, tail = ""] = DOT_SEGMENT.exec(part) ?? [];
		if (!dots) {
			out.push(part);
			continue;
		}
		if (dots === "..") {
			if (out.length > 1 && out[out.length - 1] !== "..") out.pop();
			else out.push(dots);
		}
		out[out.length - 1] += tail;
	}
	return out.join("/");
}

/** The one form a source and a link are compared in. */
export function normalise(text: string): string {
	const plain = text
		.replace(UNICODE_ESCAPE, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
		.replace(SPACE_ESCAPE, " ")
		.replaceAll("\\", "")
		.replace(ANSI, "")
		// Escaped twice or more.
		.replace(/&(?:amp;){2,}/g, "&amp;")
		.replace(/&amp;(?=#?[a-z0-9]{1,8};)/gi, "&")
		.replace(ENTITY, (whole, name?: string, decimal?: string, hex?: string) => {
			if (name) return NAMED[name];
			const code = decimal ? Number(decimal) : parseInt(hex ?? "", 16);
			return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		})
		// Before percent-decoding, so that an encoded space does not end a tracking value.
		.replace(QUERY, canonicalQuery)
		.replace(ENCODED, (sequence) => decodeURIComponent(sequence))
		.replace(ZERO_WIDTH, "")
		.replace(PATH, withoutDotSegments)
		.toLowerCase();
	return (ACCENT_RUN.test(plain) ? plain : plain.normalize("NFC"))
		.replaceAll("+", " ")
		.replace(/:(?:443|80)(?![0-9])/g, "")
		.replace(/(?<!\/)\/+(?=[?#])/g, "");
}

/** What to look for, per link: the address itself and, for a page, the parts of a relative one. */
export function probesOf(key: string) {
	const address = key.slice("https://".length);
	const whole: Probe[] = [];
	const hosts: Probe[] = [];
	const paths: Probe[] = [];
	// An arXiv paper or a YouTube video is known by its id.
	const paper = /^(?:arxiv\.org\/abs\/|youtube\.com\/watch\?v=)(.+)$/.exec(address);
	const doi = address.startsWith("doi.org/10.") ? address.slice("doi.org/".length) : undefined;
	const slash = address.search(/[/?]/);
	const host = slash < 0 ? address : address.slice(0, slash);
	const rest = address.slice(host.length);
	const names = [host];
	if (host.includes("xn--")) {
		const [name, port] = host.split(":");
		const unicode = domainToUnicode(name);
		if (unicode) names.push(port ? `${unicode}:${port}` : unicode);
	}
	const add = (list: Probe[], text: string, before: Probe["before"], anyPage?: boolean) => {
		const needle = normalise(text);
		if (needle && needle.length <= MAX_NEEDLE) list.push({ key, needle, before, anyPage });
	};
	if (paper) add(whole, paper[1], "id");
	else if (doi) add(whole, doi, "doi");
	else for (const name of names) add(whole, name + rest, "host", !rest);
	if (!paper && !doi && rest.startsWith("/") && rest.length > 1) {
		for (const name of names) add(hosts, name, "host", true);
		add(paths, rest, "relative");
	}
	return { whole, hosts, paths };
}

const HOST_CHAR = /[a-z0-9\-_]/;

/** Whether a parameter that names another page starts here. */
function parameter(text: string, at: number): boolean {
	const name = text.slice(at, at + 40).split(/[=&#\s]/, 1)[0];
	// `&nbsp;` and `&hellip;` are entities, not parameters.
	return /^[a-z0-9_[\]-]/.test(name) && !/^[a-z][a-z0-9]*;/.test(name) && !TRACKING.test(name);
}

/** Whether the address in the text clearly goes on to another page. */
function goesOn(text: string, at: number, probe: Probe): boolean {
	// `Mercury_(planet)` and `Paris,_France` name other pages than `Mercury` and `Paris`.
	if (!probe.anyPage && (text.startsWith("_(", at) || text.startsWith(",_", at))) return true;
	let end = at;
	// `_url_` and `~~url~~` are emphasis, not part of the address.
	while (end < at + 8 && (text[end] === "_" || text[end] === "~")) end += 1;
	const char = text[end] ?? "";
	if (end > at) return /[a-z0-9\-=%]/.test(char);
	const next = text[end + 1] ?? "";
	if (probe.anyPage) return HOST_CHAR.test(char) || (char === "." && /[a-z0-9]/.test(next));
	if (/[a-z0-9\-=%]/.test(char)) return true;
	// A repository's address with `.git` is the repository.
	if (text.startsWith(".git", end) && !/[a-z0-9\-_]/.test(text[end + 4] ?? "")) return false;
	if (char === "/") return /[a-z0-9@]/.test(next);
	if (char === ".") return /[a-z0-9]/.test(next);
	if (char === "?") return parameter(text, end + 1);
	// Without a query of its own, an `&` belongs to whatever holds the address.
	return char === "&" && probe.needle.includes("?") && parameter(text, end + 1);
}

function mayPrecede(text: string, at: number, probe: Probe): boolean {
	if (at === 0) return true;
	const char = text[at - 1];
	if (probe.before === "relative") return /["'`(=:\s<]/.test(char);
	if (probe.before === "id") {
		return !/[a-z0-9\-_]/.test(char) && !(char === "." && /\d/.test(text[at - 2] ?? ""));
	}
	// `…/doi10.1000/x`
	if (probe.before === "doi" && text.slice(at - 3, at) === "doi") {
		return !/[a-z0-9]/.test(text[at - 4] ?? "");
	}
	if (char === "_") return !/[a-z0-9]/.test(text[at - 2] ?? "");
	if (char === ".") {
		return text.slice(at - 4, at) === "www." && !/[a-z0-9\-_.]/.test(text[at - 5] ?? "");
	}
	return !HOST_CHAR.test(char);
}

/** What publishers put after a DOI in an address. */
const DOI_TAIL = /v\d{1,3}|\.pdf|\.full|\/(?:full|pdf|abstract|html|epdf|meta)/y;

function holds(text: string, probe: Probe): boolean {
	for (let at = text.indexOf(probe.needle); at >= 0; at = text.indexOf(probe.needle, at + 1)) {
		if (!mayPrecede(text, at, probe)) continue;
		let end = at + probe.needle.length;
		// A version and `.pdf` are the same paper.
		if (probe.before === "id") {
			end += /^(?:v\d{1,3})?(?:\.pdf)?/.exec(text.slice(end, end + 8))?.[0].length ?? 0;
		}
		if (probe.before === "doi") {
			DOI_TAIL.lastIndex = end;
			for (let tails = 0; tails < 4 && DOI_TAIL.test(text); tails += 1) end = DOI_TAIL.lastIndex;
		}
		// Nor does a query make it another one.
		if ((probe.before === "id" || probe.before === "doi") && text[end] === "?") return true;
		if (!goesOn(text, end, probe)) return true;
	}
	return false;
}

/** Lines joined back: an address wrapped across lines, as in the text of a PDF. */
const unwrapped = (text: string) =>
	text
		.split("\n")
		.map((line) => line.trim())
		.join("");

/** The keys of the probes the text holds. `pace` pauses now and then, and throws when out of time. */
export async function find(
	text: string,
	probes: Probe[],
	pace: () => Promise<void>,
	{ wrapped = false } = {}
): Promise<Set<string>> {
	const found = new Set<string>();
	let left = probes;
	for (let from = 0; left.length > 0 && from < text.length; from += CHUNK) {
		const part = text.slice(from, from + CHUNK + OVERLAP);
		for (const form of wrapped && part.includes("\n") ? [part, unwrapped(part)] : [part]) {
			await pace();
			const plain = normalise(form);
			for (const probe of left) {
				await pace();
				if (!found.has(probe.key) && holds(plain, probe)) found.add(probe.key);
			}
			left = left.filter((probe) => !found.has(probe.key));
		}
		if (from + CHUNK + OVERLAP >= text.length) break;
	}
	return found;
}

/** A link attribute, a page snapshot's `url:` or a Markdown target, and its address. */
const REFERENCE = /(?:href=|src=|\burl: |\]\()["']?([^\s"'<>`]{1,2000})/g;

/** A relative address without what `./`, `../`, a fragment or punctuation add; else nothing. */
function relative(reference: string): string | undefined {
	const bare = reference.split("#", 1)[0].replace(/^(?:\.{1,2}\/)+/, "");
	// Already covered when it starts with `/`; a scheme makes it absolute.
	if (/^(?:[/?]|[a-z][a-z0-9+.-]*:)/.test(bare)) return undefined;
	let end = bare.length;
	const closing = bare.includes("(") ? "" : ")";
	while (end > 0 && `/.,;${closing}`.includes(bare[end - 1])) end -= 1;
	return bare.slice(0, end) || undefined;
}

/** The relative addresses a page snapshot or HTML links to. */
export async function relativeReferences(
	text: string,
	pace: () => Promise<void>
): Promise<Set<string>> {
	const found = new Set<string>();
	for (let from = 0; from < text.length; from += CHUNK) {
		await pace();
		for (const [, reference] of normalise(text.slice(from, from + CHUNK + OVERLAP)).matchAll(
			REFERENCE
		)) {
			const address = relative(reference);
			if (address) found.add(address);
		}
		if (from + CHUNK + OVERLAP >= text.length) break;
	}
	return found;
}

/** Whether one of the references is the end of the path, from some directory on. */
export function resolves(path: string, references: Set<string>): boolean {
	const query = path.indexOf("?");
	const end = query < 0 ? path.length : query;
	for (let at = 0, tried = 0; at < end && tried < 32; at += 1) {
		if (path[at] !== "/") continue;
		tried += 1;
		if (references.has(path.slice(at + 1))) return true;
	}
	return false;
}

/** Every string inside a stored value; the bytes of pictures and sound are not text. */
export function stringsIn(value: unknown, out: string[] = [], depth = 0): string[] {
	if (typeof value === "string") out.push(value);
	else if (value && typeof value === "object" && depth < 20) {
		for (const [name, inner] of Object.entries(value)) {
			if (name !== "data" && name !== "blob") stringsIn(inner, out, depth + 1);
		}
	}
	return out;
}
