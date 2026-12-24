/**
 * Web addresses as users and models write them: `example.org/page` and `http://example.org/page` mean
 * the same HTTPS address here, the only kind `web_fetch` reads.
 */

/** File names look like addresses: `notes.md` is a file unless a path or `www.` says otherwise. */
const FILE_ENDING =
	/\.(?:md|txt|rst|py|js|mjs|cjs|jsx|ts|tsx|sh|rs|go|rb|pl|php|java|kt|cs|cpp|cc|hh|so|ps|css|html?|xml|json|ya?ml|toml|ini|cfg|conf|env|lock|log|csv|tsv|sql|db|pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|epub|zip|gz|tar|tgz|rar|png|jpe?g|gif|webp|avif|svg|bmp|tiff?|mp3|mp4|mov|wav|bin|exe|dmg|iso|app|ai|svelte|vue|ipynb)$/i;
const HOST = String.raw`(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}[a-z]{2,24}`;
const BARE = new RegExp(`^${HOST}(?::\\d{1,5})?(?:[/?#].*)?$`, "i");
/** Not inside a longer word, an e-mail address, a path or another address. */
const BARE_IN_TEXT = new RegExp(
	`(?<![\\w@/.:%=&?#+-])${HOST}(?::\\d{1,5})?(?![\\w@-])(?:[/?#][^\\s<>"')\\]]*)?`,
	"gi"
);
const WITH_SCHEME = /https?:\/\/[^\s<>"')\]]+/gi;

function parsed(value: string): string | null {
	try {
		const url = new URL(value);
		return url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
}

/** The HTTPS address a tool call means, or null. */
export function requestedAddress(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (/^https?:\/\//i.test(text)) return parsed(text.replace(/^http:/i, "https:"));
	return BARE.test(text) ? parsed(`https://${text}`) : null;
}

/** Every address a user wrote in a message, with or without `https://`. */
export function addressesInText(text: string): string[] {
	const found = new Set<string>();
	const add = (written: string) => {
		// "See example.org/a." names the address without the full stop; both readings are the user's.
		for (const form of [written, written.replace(/[.,;:!?*_`]+$/, "")]) {
			const address = requestedAddress(form);
			if (address) found.add(address);
		}
	};
	for (const [written] of text.matchAll(WITH_SCHEME)) add(written);
	for (const [written] of text.replace(WITH_SCHEME, " ").matchAll(BARE_IN_TEXT)) {
		const host = written.split(/[/?#:]/)[0];
		if (host.length < written.length || /^www\./i.test(host) || !FILE_ENDING.test(host))
			add(written);
	}
	return [...found];
}
