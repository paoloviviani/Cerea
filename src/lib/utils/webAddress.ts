/**
 * Web addresses as users and models write them: `example.org/page` and `http://example.org/page` mean
 * the same HTTPS address here, the only kind `web_fetch` reads.
 */

/** File names look like addresses: `notes.md` is a file unless a path or `www.` says otherwise. */
const FILE_ENDING =
	/\.(?:md|txt|rst|py|js|mjs|cjs|jsx|ts|tsx|sh|rs|go|rb|pl|php|java|kt|cs|cpp|cc|hh|so|ps|css|html?|xml|json|ya?ml|toml|ini|cfg|conf|env|lock|log|csv|tsv|sql|db|pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|epub|zip|gz|tar|tgz|rar|png|jpe?g|gif|webp|avif|svg|bmp|tiff?|mp3|mp4|mov|wav|bin|exe|dmg|iso|app|ai|svelte|vue|ipynb)$/i;
const HOST = String.raw`(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}[a-z]{2,24}`;
const BARE = new RegExp(`^${HOST}(?::\\d{1,5})?(?:[/?#].*)?$`, "i");
/** Not a piece of something longer: a word in any alphabet, an e-mail address, a path, a call. */
const BARE_IN_TEXT = new RegExp(
	`(?<![\\p{L}\\p{N}_@/.:%=&?#+-])${HOST}(?::\\d{1,5})?` +
		`(?![\\p{L}\\p{N}_@(-]|\\.[\\p{L}\\p{N}]|:\\d)(?:[/?#][^\\s<>"')\\]]*)?`,
	"giu"
);
const WITH_SCHEME = /https?:\/\/[^\s<>"')\]]+/gi;
const WITH_HTTPS = /https:\/\/[^\s<>"')\]]+/gi;
const ENDING_MARKS = ".,;:!?*_`";

function parsed(value: string): string | null {
	try {
		const url = new URL(value);
		// Read as http first, so that its own port 80 does not stay behind.
		if (url.protocol === "http:") url.protocol = "https:";
		return url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
}

/** The HTTPS address a tool call means, or null. */
export function requestedAddress(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (/^https?:/i.test(text)) return parsed(text);
	return BARE.test(text) ? parsed(`https://${text}`) : null;
}

/** Without the punctuation that ends a sentence. A loop: a pattern takes quadratic time here. */
function withoutEndingMarks(written: string): string {
	let end = written.length;
	while (end > 0 && ENDING_MARKS.includes(written[end - 1])) end -= 1;
	return written.slice(0, end);
}

/** Every address a user wrote in a message, with or without `https://`. */
export function addressesInText(text: string): string[] {
	const found = new Set<string>();
	const add = (written: string) => {
		// "See example.org/a." names the address without the full stop; both readings are the user's.
		for (const form of [written, withoutEndingMarks(written)]) {
			const address = requestedAddress(form);
			if (address) found.add(address);
		}
	};
	for (const [written] of text.matchAll(WITH_SCHEME)) add(written);
	// Also one written inside an `http://` address, as archives do.
	for (const [written] of text.matchAll(WITH_HTTPS)) add(written);
	for (const [written] of text.replace(WITH_SCHEME, " ").matchAll(BARE_IN_TEXT)) {
		const host = written.split(/[/?#:]/, 1)[0];
		if (written.includes("/") || /^www\./i.test(host) || !FILE_ENDING.test(host)) add(written);
	}
	return [...found];
}
