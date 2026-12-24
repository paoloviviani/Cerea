/**
 * The page's main pictures, for `web_fetch`: text alone leaves a model that was asked for a page
 * with its photos no way to name them. Listed like the links (`./links`): bounded, deduplicated,
 * page furniture (logos, icons, avatars, thumbnails) skipped where that is cheap to see.
 */

import { logger } from "#lib/server/logger.ts";
import { safeSlice } from "#lib/utils/cutText.ts";
import { lineOfText, parseContent, resolveAddress } from "./links";

export interface PagePicture {
	/** The page's own description (alt text or caption), "" when it gives none. */
	text: string;
	url: string;
}

export const MAX_PICTURES = 20;
export const MAX_PICTURES_BYTES = 3_072;
/** Where collecting stops: a page can hold any number of them, and this runs on the server's one thread. */
const MAX_COLLECTED = 200;
const MAX_TEXT = 100;
const MAX_URL_CHARS = 500;
/** A picture declared smaller than this on a side is an icon or a thumbnail. */
const MIN_SIDE_PX = 100;
/** Where lazy-loading scripts keep the real address while `src` holds a placeholder. */
const LAZY_ATTRIBUTES = ["data-src", "data-lazy-src", "data-original", "data-orig-file"];
const FURNITURE_CLASS = /(^|[\s_-])(avatar|emoji|logo|icon|sprite)($|[\s_-])/i;
/** Pictures that are never content, and SVG, which is not a picture file here. */
const FURNITURE_URL = /^https:\/\/([\w-]+\.)?gravatar\.com\/|\/emoji\/|\.svgz?($|\?)/i;

/** The HTTPS address of a picture, or null. A browser upgrades an `http:` picture the same way. */
function pictureAddress(raw: string | null | undefined, base: string): string | null {
	const resolved = raw ? resolveAddress(raw, base) : null;
	if (!resolved) return null;
	const url = resolved.replace(/^http:/, "https:");
	return url.length > MAX_URL_CHARS || FURNITURE_URL.test(url) ? null : url;
}

/** The widest (or densest) address of a `srcset`. */
function largestOf(srcset: string | null): string | null {
	let best: { url: string; size: number } | null = null;
	// Commas also occur inside addresses: a separator is a comma followed by a space.
	for (const candidate of (srcset ?? "").split(/,\s+/)) {
		const [url, size] = candidate.trim().split(/\s+/);
		const value = Number.parseFloat(size ?? "1") || 0;
		if (url && (!best || value > best.size)) best = { url, size: value };
	}
	return best?.url ?? null;
}

function isSmall(img: Element): boolean {
	return ["width", "height"].some((side) => {
		const value = img.getAttribute(side)?.trim() ?? "";
		return /^\d+(px)?$/.test(value) && Number.parseInt(value, 10) < MIN_SIDE_PX;
	});
}

/** One picture in its several sizes (`photo-720x480.jpg`) is one picture. */
function sameKey(url: string): string {
	return url.replace(/[?#].*$/, "").replace(/-\d{2,4}x\d{2,4}(?=\.\w+$)/, "");
}

/** The caption of the figure a picture is in: by the HTML standard, its first or last child. */
function captionOf(img: Element): string {
	const figure = img.closest("figure");
	const caption = [figure?.firstElementChild, figure?.lastElementChild].find(
		(child) => child?.localName === "figcaption"
	);
	return caption?.textContent ?? "";
}

function describe(img: Element): string {
	const text = lineOfText(img.getAttribute("alt") || captionOf(img));
	// Text that is itself an address can pass a different one off as the picture's.
	if (text.includes("://")) return "";
	return text.length > MAX_TEXT ? `${safeSlice(text, 0, MAX_TEXT - 1)}…` : text;
}

/** The page's main pictures in document order, the one it presents itself with first when it is not in the text. */
export function extractMainPictures(html: string, baseUrl: string): PagePicture[] {
	try {
		const parsed = parseContent(html, baseUrl);
		if (!parsed) return [];
		const { document, root, base } = parsed;
		const collect = (scope: ParentNode): PagePicture[] => {
			const seen = new Set<string>();
			const pictures: PagePicture[] = [];
			for (const img of scope.querySelectorAll("img")) {
				if (pictures.length >= MAX_COLLECTED) break;
				if (isSmall(img) || FURNITURE_CLASS.test(img.getAttribute("class") ?? "")) continue;
				const candidates = [
					...LAZY_ATTRIBUTES.map((name) => img.getAttribute(name)),
					img.getAttribute("src"),
					largestOf(img.getAttribute("data-srcset")),
					largestOf(img.getAttribute("srcset")),
				];
				let url: string | null = null;
				for (const candidate of candidates) url ??= pictureAddress(candidate, base);
				if (!url || seen.has(sameKey(url))) continue;
				seen.add(sameKey(url));
				pictures.push({ text: describe(img), url });
			}
			return pictures;
		};
		let pictures = collect(root);
		if (pictures.length === 0 && root !== document) pictures = collect(document);
		const lead = pictureAddress(
			document.querySelector('meta[property="og:image"]')?.getAttribute("content"),
			base
		);
		if (lead && !pictures.some((picture) => sameKey(picture.url) === sameKey(lead))) {
			pictures.unshift({ text: "the page's own preview picture", url: lead });
		}
		return pictures;
	} catch (err) {
		logger.warn({ err, url: baseUrl }, "page_pictures_failed");
		return [];
	}
}

/**
 * The labelled block placed before the page's text, within the count and byte caps ("" when empty),
 * and the addresses it holds.
 */
export function formatPictures(pictures: PagePicture[]): { text: string; urls: string[] } {
	const urls: string[] = [];
	const lines: string[] = [];
	const header = "Main pictures on this page, as text: address";
	// The header, its count suffix and colon are inside the cap too.
	let bytes = Buffer.byteLength(header) + 28;
	for (const picture of pictures) {
		if (lines.length >= MAX_PICTURES) break;
		const line = `- ${picture.text || "(no description)"}: ${picture.url}`;
		const size = Buffer.byteLength(line) + 1;
		if (bytes + size > MAX_PICTURES_BYTES) continue;
		bytes += size;
		lines.push(line);
		urls.push(picture.url);
	}
	if (lines.length === 0) return { text: "", urls };
	const total = `${pictures.length}${pictures.length >= MAX_COLLECTED ? " or more" : ""}`;
	const more = pictures.length > lines.length ? ` (${lines.length} of ${total})` : "";
	return { text: `${header}${more}:\n${lines.join("\n")}`, urls };
}
