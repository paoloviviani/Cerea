/**
 * Pictures in a native document (C273). A picture added in the editor is stored as a chat file and
 * the Markdown holds a short reference instead of the picture's bytes:
 *
 *     ![alt text](cerea-file:<sha256>)
 *
 * `<sha256>` is the content hash of the stored file (64 lowercase hex). The page shows it through
 * `/conversation/<id>/output/<sha256>`; the exports read the bytes from the store.
 */
export const FILE_REF_SCHEME = "cerea-file:";
const FILE_REF = /^cerea-file:([0-9a-f]{64})$/;

/** What can be placed in a document: pictures a browser and the exports both show. */
export const PICTURE_MIMES: ReadonlySet<string> = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);

export function fileRef(sha256: string): string {
	return `${FILE_REF_SCHEME}${sha256}`;
}

/** The hash a `cerea-file:` reference names, or undefined for any other address. */
export function parseFileRef(reference: string): string | undefined {
	return FILE_REF.exec(reference.trim())?.[1];
}

/** Where the page loads a stored picture from. `base` is the app's base path (may be empty). */
export function fileUrl(base: string, conversationId: string, sha256: string): string {
	return `${base}/conversation/${conversationId}/output/${sha256}`;
}

/**
 * The document's Markdown with each `cerea-file:` reference replaced by the page address of the
 * picture (for showing it); other addresses are left alone. Fenced and inline code are skipped
 * only by the pattern needing a full 64-hex reference, which never occurs in prose by accident.
 */
export function showFileRefs(markdown: string, base: string, conversationId: string): string {
	return markdown.replace(/\(\s*cerea-file:([0-9a-f]{64})(?=[\s)])/g, (_all, sha: string) => {
		return `(${fileUrl(base, conversationId, sha)}`;
	});
}

/** The reverse of `showFileRefs` for one address: the page address back to its reference. */
export function hideFileUrl(url: string, base: string, conversationId: string): string {
	const prefix = fileUrl(base, conversationId, "");
	if (url.startsWith(prefix)) {
		const sha = url.slice(prefix.length).split(/[?#]/)[0];
		if (/^[0-9a-f]{64}$/.test(sha)) return fileRef(sha);
	}
	return url;
}

/**
 * A stored picture's reference replaced by its alt text, for a reader who cannot open the chat's
 * files (a public share link shows the words of a document, not its pictures).
 */
export function withoutFileRefs(markdown: string): string {
	return replaceWithAlt(markdown, (address) => address.startsWith(FILE_REF_SCHEME));
}

/**
 * The alt text in place of each picture whose address only names a file (`chart.png`,
 * `/mnt/data/photo.jpg`), which the page cannot load: what the assistant writes before the server
 * has put the stored reference there, and a name that is no file of the chat. Code, web
 * addresses, `data:` images and `cerea-file:` references are left alone.
 */
export function withoutUnplacedPictures(markdown: string): string {
	return replaceWithAlt(
		markdown,
		(address) =>
			!/^[a-z][a-z0-9+.-]*:/i.test(address) &&
			(!address.startsWith("/") || address.startsWith("/mnt/"))
	);
}

function replaceWithAlt(markdown: string, drop: (address: string) => boolean): string {
	let out = "";
	let from = 0;
	for (const picture of findPictures(markdown)) {
		if (picture.start < from || !drop(picture.address)) continue;
		out += markdown.slice(from, picture.start) + picture.alt;
		from = picture.end;
	}
	return out + markdown.slice(from);
}

/** A picture written in Markdown text, outside code. Offsets are into the text given. */
export interface PictureSpan {
	/** The whole `![alt](address "title")`. */
	start: number;
	end: number;
	alt: string;
	/** The address without its angle brackets. */
	address: string;
	/** The address as written (angle brackets included). */
	addressStart: number;
	addressEnd: number;
}

/** A fence's opening or closing run, also inside a quote or a list item. */
const FENCE = /^(?:\s*>)*\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)$/;

/** Whether an odd number of backslashes stands before `at`. */
function escaped(text: string, at: number): boolean {
	let count = 0;
	while (text[at - 1 - count] === "\\") count++;
	return count % 2 === 1;
}

/** `text` with its inline code spans blanked, the line breaks and the length kept. */
function maskSpans(text: string): string {
	const chars = text.split("");
	const runs = [...text.matchAll(/`+/g)];
	for (let i = 0; i < runs.length; i++) {
		let start = runs[i].index;
		let length = runs[i][0].length;
		// An escaped first backtick is plain text.
		if (escaped(text, start)) {
			start += 1;
			length -= 1;
		}
		if (length === 0) continue;
		const close = runs.findIndex((run, j) => j > i && run[0].length === length);
		if (close === -1) continue;
		const end = runs[close].index + length;
		for (let k = start; k < end; k++) if (chars[k] !== "\n") chars[k] = "_";
		i = close;
	}
	return chars.join("");
}

/** `markdown` with fenced code and inline code blanked, the offsets unchanged. */
function maskCode(markdown: string): string {
	const out: string[] = [];
	/** The lines of the paragraph being read: an inline code span does not leave it. */
	let paragraph: string[] = [];
	let fence: string | undefined;
	const flush = () => {
		if (paragraph.length) out.push(maskSpans(paragraph.join("\n")));
		paragraph = [];
	};
	for (const line of markdown.split("\n")) {
		const mark = FENCE.exec(line);
		if (fence) {
			if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = undefined;
			out.push(" ".repeat(line.length));
		} else if (mark && !(mark[1].startsWith("`") && mark[2].includes("`"))) {
			flush();
			fence = mark[1];
			out.push(" ".repeat(line.length));
		} else if (!line.trim()) {
			flush();
			out.push(line);
		} else {
			paragraph.push(line);
		}
	}
	flush();
	return out.join("\n");
}

const TITLE_AND_CLOSE = /^\s*(?:"[^"\n]*"|'[^'\n]*')?\s*\)/;

/**
 * The pictures of a Markdown text, outside code. Looser than CommonMark on one point, because a
 * model writes it: an address with spaces needs no angle brackets.
 */
export function findPictures(markdown: string): PictureSpan[] {
	const text = maskCode(markdown);
	const found: PictureSpan[] = [];
	for (let start = text.indexOf("!["); start !== -1; start = text.indexOf("![", start + 2)) {
		if (escaped(text, start)) continue;
		let i = start + 2;
		for (let depth = 0; i < text.length; i++) {
			if (text[i] === "\\") i++;
			else if (text[i] === "[") depth++;
			else if (text[i] === "]" && depth-- === 0) break;
			else if (text[i] === "\n" && text[i + 1] === "\n") i = text.length;
		}
		if (text[i] !== "]" || text[i + 1] !== "(") continue;
		const alt = markdown.slice(start + 2, i);
		let addressStart = i + 2;
		while (/\s/.test(text[addressStart] ?? "")) addressStart++;
		let addressEnd = addressStart;
		if (text[addressStart] === "<") {
			const close = text.indexOf(">", addressStart);
			if (close === -1 || text.slice(addressStart, close).includes("\n")) continue;
			addressEnd = close + 1;
		} else {
			for (let depth = 0; addressEnd < text.length; addressEnd++) {
				const c = text[addressEnd];
				if (c === "\n" || (c === ")" && depth-- === 0)) break;
				if (c === "(") depth++;
				if (/\s/.test(c) && TITLE_AND_CLOSE.test(text.slice(addressEnd))) break;
			}
			while (addressEnd > addressStart && /\s/.test(text[addressEnd - 1])) addressEnd--;
		}
		const close = TITLE_AND_CLOSE.exec(text.slice(addressEnd));
		const written = markdown.slice(addressStart, addressEnd);
		const address = written.startsWith("<") ? written.slice(1, -1) : written;
		if (!close || !address) continue;
		found.push({
			start,
			end: addressEnd + close[0].length,
			alt,
			address,
			addressStart,
			addressEnd,
		});
	}
	return found;
}
