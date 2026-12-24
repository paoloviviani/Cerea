/**
 * Pictures the assistant puts in a native document (the `artifact` tool). The model writes
 * `![alt](chart.png)`, naming a file of the chat; the document stores the same reference the
 * editor's pictures use (`cerea-file:<sha256>`, `utils/documentFiles.ts`). Pictures are read line
 * by line, as the exporter reads them, and written back in the one form every reader takes. An AVIF
 * file is converted first (the editor and the exports do not take it), so its reference is the
 * converted bytes' hash.
 */
import type { ObjectId } from "mongodb";
import { fileTypeFromBuffer } from "file-type";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import {
	branchOf,
	numberedRows,
	onBranch,
	withheldAttachmentNamed,
} from "#lib/server/execution/fileVersions.ts";
import { listConversationFiles } from "#lib/server/files/conversationFiles.ts";
import {
	statFile,
	storedSizes,
	withheldMessage,
	withheldOf,
} from "#lib/server/files/downloadFile.ts";
import { contentHash, writeAttachmentBytes } from "#lib/server/files/uploadFile.ts";
import {
	MAX_PICTURES,
	MAX_PICTURE_BYTES,
	MAX_TOTAL_PICTURE_BYTES,
} from "#lib/server/documents/nativeExport.ts";
import {
	findConversationFile,
	listFileVersions,
} from "#lib/server/textGeneration/builtinTools/conversationFiles.ts";
import { FILE_REF_SCHEME, PICTURE_MIMES, fileRef, parseFileRef } from "#lib/utils/documentFiles.ts";
import { safeSlice } from "#lib/utils/cutText.ts";
import { MOUNT_ROOT, OUTPUT_ROOT } from "#lib/utils/execution/protocol.ts";

/** How many of the chat's pictures a note lists. */
const MAX_LISTED = 20;

/** The longest alt text the document service reads (`_IMG` in its `spec.py`). */
const MAX_ALT = 300;

/** What a document holds; an animated PNG may be stored under its own type. */
const holdable = (mime: string) => PICTURE_MIMES.has(mime) || mime === "image/apng";

/** A file of the chat that can be named: what a document holds, or AVIF, converted on placement. */
const placeable = (mime: string) => holdable(mime) || mime === "image/avif";

interface Files {
	conversationId: ObjectId;
	/** The assistant message being written: only its branch's files can be named. */
	messageId?: string;
}

interface Named {
	/** The name as the model wrote it, percent-encoding undone. */
	written: string;
	/** The file's name without the sandbox folder. */
	name: string;
	source: "mounted" | "output";
	/** A sandbox path means a file of the chat; a bare name may be anything (a README's). */
	path: boolean;
}

/** The file an address names; undefined for a web address, a `data:` image, a folder path... */
function namedFile(address: string): Named[] {
	let decoded = address;
	try {
		decoded = decodeURIComponent(address);
	} catch {
		// A lone "%" is part of the name.
	}
	return [...new Set([decoded, address])].flatMap((written): Named[] => {
		for (const [root, source] of [
			[MOUNT_ROOT, "mounted"],
			[OUTPUT_ROOT, "output"],
		] as const) {
			if (!written.startsWith(`${root}/`)) continue;
			return [{ written, name: written.slice(root.length + 1), source, path: true }];
		}
		if (/[/\\]|^[a-z][a-z0-9+.-]*:|^[#?]|^\.{1,2}$/i.test(written)) return [];
		return [{ written, name: written, source: "mounted", path: false }];
	});
}

/** Whether the chat (this branch of it) has a file of this name, withheld ones included. */
async function exists(named: Named, files: Files, branch: ReadonlySet<string> | undefined) {
	return (
		!!(await listFileVersions(files.conversationId, named.name, branch, true)) ||
		!!(await withheldAttachmentNamed(files.conversationId, named.name))
	);
}

/** A picture written on one line; the offsets are into the whole text. */
export interface Picture {
	start: number;
	end: number;
	addressStart: number;
	addressEnd: number;
	/** The address without angle brackets and backslash escapes. */
	address: string;
	alt: string;
	/** With its quotes; empty when there is none. */
	title: string;
}

/**
 * `![alt](address "title")`. Every repetition is bounded and a character can be read one way only,
 * so the time stays linear in the line. An alt text may hold one level of brackets, but no link or
 * picture: of a picture in a picture only the inner one is read.
 */
const PICTURE =
	/!\[((?:\\.|[^[\]\\\n\r]|\[(?:\\.|[^[\]\\\n\r]){0,1000}\](?!\()){0,1000})\]\(([ \t]{0,100}<[^<>\n\r]{1,500}>[ \t]{0,500}|(?:\\.|[^()<>"\\\n\r]|\((?:\\.|[^()<>"\\\n\r]){0,500}\)){1,500})(?:("(?:\\[^"\n\r]|[^"\\\n\r]){0,300}")[ \t]{0,100})?\)/g;

/** What stands before a fence (quote marks, a list marker), its run, and what follows it. */
const FENCE = /^([\s>]{0,100}(?:(?:[-*+]|\d{1,9}[.)])\s{1,10})?)(`{3,}(?=[^`]*$)|~{3,})/;

interface Fence {
	run: string;
	quoted: boolean;
	/** In a list item: how far its marker is indented. */
	item?: number;
}

function opens(line: string): Fence | undefined {
	const mark = FENCE.exec(line);
	if (!mark) return undefined;
	const marker = mark[1].search(/[^\s>]/);
	return { run: mark[2], quoted: mark[1].includes(">"), ...(marker >= 0 ? { item: marker } : {}) };
}

/** Whether `line` is the fence's closing line: the same character, as long or longer, alone. */
function closes(line: string, fence: Fence): boolean {
	const text = (fence.quoted ? line.replace(/^[\s>]+/, "") : line).trim();
	return text.startsWith(fence.run) && [...text].every((char) => char === fence.run[0]);
}

/** Whether `line` is past the quote or the list item that holds the fence, which ends it too. */
function leaves(line: string, fence: Fence): boolean {
	if (fence.quoted) return !/^\s*>/.test(line);
	return fence.item !== undefined && !!line.trim() && line.search(/\S/) <= fence.item;
}

/** A 'single quoted' title, which the pattern reads as the address's end. */
const SINGLE_QUOTED = /^(.*\S)[ \t]+'([^'\\]*)'$/;

/** Whether an odd number of backslashes stands before `at`. */
function escaped(text: string, at: number): boolean {
	let slashes = 0;
	while (text[at - slashes - 1] === "\\") slashes++;
	return slashes % 2 === 1;
}

/** The line with its inline code spans blanked out, at the same length. */
function withoutCode(line: string): string {
	if (!line.includes("`")) return line;
	const runs = [...line.matchAll(/`+/g)].map((run) => {
		// An escaped backtick is text: the run opens with the ones after it.
		const skipped = escaped(line, run.index) ? 1 : 0;
		return { at: run.index + skipped, size: run[0].length - skipped, length: run[0].length };
	});
	/** For each run, the next one that can close it. */
	const closer: Array<number | undefined> = [];
	const later = new Map<number, number>();
	for (let i = runs.length - 1; i >= 0; i--) {
		closer[i] = later.get(runs[i].size);
		later.set(runs[i].length, i);
	}
	let out = "";
	let copied = 0;
	for (let i = 0; i < runs.length; i++) {
		const close = closer[i];
		if (close === undefined) continue;
		const end = runs[close].at + runs[close].size;
		const start = runs[i].at;
		out += line.slice(copied, start) + "_".repeat(end - start);
		copied = end;
		i = close;
	}
	return out + line.slice(copied);
}

/**
 * The pictures of a Markdown text as the placement sees them: line by line like the exporter
 * (`nativeExport.ts`), outside fenced blocks and single-line code spans. Reference-style pictures
 * and pictures broken over lines are not seen.
 */
export function picturesIn(markdown: string): Picture[] {
	const pictures: Picture[] = [];
	let fence: Fence | undefined;
	/** As the exporter counts fences: a picture placed where it sees code would be missing there. */
	let exporterFenced = false;
	let offset = 0;
	for (const line of markdown.split("\n")) {
		const lineStart = offset;
		offset += line.length + 1;
		if (/^\s*(```|~~~)/.test(line)) exporterFenced = !exporterFenced;
		if (fence && leaves(line, fence)) fence = undefined;
		if (fence) {
			if (closes(line, fence)) fence = undefined;
			continue;
		}
		fence = opens(line);
		if (fence) continue;
		if (exporterFenced || !line.includes("](")) continue;
		const masked = withoutCode(line);
		for (const match of masked.matchAll(PICTURE)) {
			if (escaped(masked, match.index)) continue;
			const [, alt, destination, title = ""] = match;
			const from = match.index + 2 + alt.length + 2;
			const written = line.slice(from, from + destination.length);
			// A title stands apart from the address.
			if (title && !/[ \t]$/.test(written)) continue;
			const quoted = title ? null : SINGLE_QUOTED.exec(written.trim());
			const trimmed = quoted?.[1] ?? written.trim();
			if (!trimmed) continue;
			const addressStart = lineStart + from + written.indexOf(trimmed);
			const titleStart = from + destination.length;
			pictures.push({
				start: lineStart + match.index,
				end: lineStart + match.index + match[0].length,
				addressStart,
				addressEnd: addressStart + trimmed.length,
				address: (trimmed.startsWith("<") ? trimmed.slice(1, -1) : trimmed).replace(
					/\\([!-/:-@[-`{-~])/g,
					"$1"
				),
				alt: line.slice(match.index + 2, match.index + 2 + alt.length),
				title: quoted ? `"${quoted[2]}"` : line.slice(titleStart, titleStart + title.length),
			});
		}
	}
	return pictures;
}

/** The one form every reader takes: no brackets in the alt text, nothing round the address. */
function written(picture: Picture, ref: string): string {
	const alt = picture.alt.replace(/\\(.)|[[\]]/g, (all, after: string | undefined) => {
		const char = after ?? all;
		if (char === "[") return "(";
		return char === "]" ? ")" : all;
	});
	// A cut must not leave a backslash that would escape the closing bracket.
	const short = alt.length > MAX_ALT ? safeSlice(alt, 0, MAX_ALT).replace(/\\+$/, "") : alt;
	return `![${short}](${ref}${picture.title ? ` ${picture.title}` : ""})`;
}

/**
 * The part of `markdown` from `from` to `to`, each picture whose address lies in it written with the
 * reference `refOf` gives; only the address changes when the picture reaches outside the part.
 */
function withRefs(
	markdown: string,
	pictures: readonly Picture[],
	refOf: (picture: Picture) => string | undefined,
	{ from = 0, to = markdown.length, addressOnly = false } = {}
): string {
	let out = "";
	let copied = from;
	for (const picture of pictures) {
		if (picture.addressStart < from || picture.addressEnd > to) continue;
		const ref = refOf(picture);
		if (ref === undefined) continue;
		const whole = !addressOnly && picture.start >= from && picture.end <= to;
		const start = whole ? picture.start : picture.addressStart;
		out += markdown.slice(copied, start) + (whole ? written(picture, ref) : ref);
		copied = whole ? picture.end : picture.addressEnd;
	}
	return out + markdown.slice(copied, to);
}

/**
 * Every hash a name has stood for on this branch, the likeliest first: the versions, then the
 * ones a file remade within a turn had before (`earlierShas`).
 */
async function hashesOf(name: string, files: Files, branch: ReadonlySet<string> | undefined) {
	const listing = await listFileVersions(files.conversationId, name, branch, true);
	if (!listing) return [];
	const newestFirst = [...listing.versions].reverse();
	newestFirst.sort((a, b) => Number(b.current) - Number(a.current));
	const rows = (await numberedRows(files.conversationId, name)).filter((r) => onBranch(r, branch));
	return [
		...newestFirst.map((v) => v.sha256),
		...rows.reverse().flatMap((r) => [...(r.earlierShas ?? [])].reverse()),
	];
}

/**
 * `oldStr` as the document has it: unchanged when it occurs in `latest`, otherwise with the file
 * names of its pictures turned into the references placed for them. Stores nothing.
 */
export async function nameOldPictures(latest: string, oldStr: string, files: Files) {
	if (latest.includes(oldStr)) return oldStr;
	const pictures = picturesIn(oldStr);
	const branch = await branchOf(files.conversationId, files.messageId);
	const refs = new Map<Picture, string>();
	for (const picture of pictures) {
		for (const named of namedFile(picture.address)) {
			// Any hash the name has had may be the one that was placed.
			const placed = (await hashesOf(named.name, files, branch)).find((sha256) =>
				latest.includes(fileRef(sha256))
			);
			if (!placed) continue;
			refs.set(picture, fileRef(placed));
			break;
		}
	}
	const refOf = (picture: Picture) => refs.get(picture);
	const asPlaced = withRefs(oldStr, pictures, refOf);
	// A document written by hand may keep the brackets or the spacing the placement would not.
	return latest.includes(asPlaced)
		? asPlaced
		: withRefs(oldStr, pictures, refOf, { addressOnly: true });
}

/** An AVIF picture as JPEG, or as PNG when it is transparent; undefined when it cannot be read. */
async function convertAvif(bytes: Buffer) {
	try {
		const { default: sharp } = await import("sharp");
		const image = sharp(bytes, { limitInputPixels: 40_000_000 });
		const { hasAlpha } = await image.metadata();
		const opaque = !hasAlpha || (await image.stats()).isOpaque;
		const upright = image.autoOrient();
		return opaque
			? { mime: "image/jpeg", ext: "jpg", bytes: await upright.jpeg({ quality: 90 }).toBuffer() }
			: { mime: "image/png", ext: "png", bytes: await upright.png().toBuffer() };
	} catch (err) {
		logger.warn({ err: String(err) }, "[artifact] failed to convert a picture");
		return undefined;
	}
}

type Placed<A> =
	| {
			ok: true;
			args: A;
			/** Lines for the tool result. */
			notes: string[];
			/** Copies what is not yet an attachment of the chat; an error text if that fails. */
			store: () => Promise<string | undefined>;
	  }
	| { ok: false; error: string };

const megabytes = (bytes: number) => `${Math.floor(bytes / (1024 * 1024))} MB`;

/** The hashes of the stored pictures a text refers to. */
const referencedIn = (markdown: string) =>
	new Set(Array.from(markdown.matchAll(/cerea-file:([0-9a-f]{64})/g), (match) => match[1]));

/** The exports' own limits over the stored pictures, applied only when the call adds one. */
function pictureLimits(had: ReadonlySet<string>) {
	const sizes = new Map<string, number>();
	let total = 0;
	let adds = false;
	/** Why one more picture of this size cannot go in. */
	const check = (key: string, size: number, name: string): string | undefined => {
		if (!sizes.has(key) && sizes.size >= MAX_PICTURES) {
			return `A document takes at most ${MAX_PICTURES} pictures. Leave some out.`;
		}
		if (!had.has(key) && size > MAX_PICTURE_BYTES) {
			return `A picture in a document can be at most ${megabytes(MAX_PICTURE_BYTES)}. Make "${name}" smaller with code first.`;
		}
		if (total + (sizes.has(key) ? 0 : size) > MAX_TOTAL_PICTURE_BYTES) {
			return `The pictures of a document can be at most ${megabytes(MAX_TOTAL_PICTURE_BYTES)} together. Make them smaller with code, or leave some out.`;
		}
		return undefined;
	};
	return {
		/** A picture the document had before the call, and keeps. */
		keep(key: string, size: number) {
			if (sizes.has(key)) return;
			sizes.set(key, size);
			total += size;
		},
		/** Before the bytes are read: refuses a new picture that cannot fit. */
		wouldRefuse: (key: string, size: number, name: string) =>
			had.has(key) || sizes.has(key) ? undefined : check(key, size, name),
		add(key: string, size: number, name: string): string | undefined {
			adds ||= !had.has(key);
			const problem = adds ? check(key, size, name) : undefined;
			if (problem) return problem;
			this.keep(key, size);
			return undefined;
		},
	};
}

/**
 * What a name would place, as far as the stored records say: no byte is read. Undefined when
 * only the bytes can tell (AVIF is converted, so its reference is another hash).
 */
async function peek(named: Named, files: Files, branch: ReadonlySet<string> | undefined) {
	const listing = await listFileVersions(files.conversationId, named.name, branch, true);
	const version =
		named.source === "output"
			? listing?.versions
					.filter((v) => v.origin === "output")
					.sort((a, b) => (a.becameCurrentAt ?? 0) - (b.becameCurrentAt ?? 0))
					.at(-1)
			: listing?.versions.find((v) => v.current);
	if (!version || version.mime === "image/avif") return undefined;
	const { sha256 } = version;
	const size =
		(await storedSizes([sha256], files.conversationId.toString())).get(sha256) ??
		(
			await collections.codeExecutionOutputs.findOne(
				{ conversationId: files.conversationId, sha256 },
				{ projection: { size: 1 } }
			)
		)?.size;
	return { sha256, size: size ?? 0 };
}

/** The privacy rule that withheld these bytes, under whatever name the chat has them. */
async function withheldBytes(conversationId: ObjectId, sha256: string) {
	const entries = await collections.blobStore.find("files", {
		filename: `${conversationId.toString()}-${sha256}`,
	});
	for (const entry of entries) {
		const withheld = withheldOf(entry.metadata);
		if (withheld) return withheld;
	}
	const conversation = await collections.conversations.findOne(
		{
			_id: conversationId,
			"messages.files": { $elemMatch: { value: sha256, withheld: { $ne: null } } },
		},
		{ projection: { "messages.files": 1 } }
	);
	return conversation?.messages
		.flatMap((message) => message.files ?? [])
		.find((file) => file.value === sha256 && file.withheld)?.withheld;
}

/** A picture to copy into the chat's files; `source` is the hash of what it was converted from. */
interface Copy {
	name: string;
	storedName: string;
	mime: string;
	bytes: Buffer;
	source?: string;
}

/** The bytes a name stands for, as a document takes them. */
async function readPicture(
	named: Named,
	files: Files,
	branch: ReadonlySet<string> | undefined
): Promise<({ ok: true } & Copy) | { ok: false; error: string }> {
	const file = await findConversationFile(files.conversationId, named.name, {
		source: named.source,
		...(branch ? { branch } : {}),
	});
	if (!file.ok) return { ok: false, error: `Picture "${named.written}": ${file.error}` };
	let { bytes } = file;
	const source = await contentHash(new Uint8Array(bytes).buffer);
	const withheld = await withheldBytes(files.conversationId, source);
	if (withheld) {
		return { ok: false, error: `Picture "${named.written}": ${withheldMessage(withheld)}` };
	}
	let mime: string | undefined = (await fileTypeFromBuffer(new Uint8Array(bytes)))?.mime;
	// An animated PNG is a PNG to every reader.
	if (mime === "image/apng") mime = "image/png";
	if (!mime || !placeable(mime)) {
		return {
			ok: false,
			error: `Picture "${named.written}" is not a PNG, JPEG, GIF, WebP or AVIF image, so it cannot go in a document. Convert it to PNG with code first, then place the PNG.`,
		};
	}
	if (mime !== "image/avif") {
		return { ok: true, name: file.name, storedName: file.name, mime, bytes };
	}
	const made = await convertAvif(bytes);
	if (!made) {
		return {
			ok: false,
			error: `Picture "${named.written}" could not be read; the AVIF file may be damaged.`,
		};
	}
	({ bytes, mime } = made);
	const storedName = `${file.name.replace(/\.avif$/i, "")}.${made.ext}`;
	return { ok: true, name: file.name, storedName, mime, bytes, source };
}

/**
 * The call's new text (`content`, or `new_str` of an update whose `old_str` occurs once in
 * `latest`) with the pictures it names by file turned into stored references. Nothing is stored
 * until `store` is called. Limits are checked against the document as it would be after the call,
 * only when it gains a picture, and before more bytes are read than can fit.
 */
export async function placePictures<
	A extends { command: string; content?: string; old_str?: string; new_str?: string },
>(args: A, latest: string | undefined, files: Files): Promise<Placed<A>> {
	const update = args.command === "update";
	const text = (update ? args.new_str : args.content) ?? "";
	// An update is read as the whole document: the new text may sit inside a code block of it,
	// or be only the address of a picture.
	const at = update ? (latest ?? "").indexOf(args.old_str ?? "") : 0;
	const before = update ? (latest ?? "").slice(0, at) : "";
	const after = update ? (latest ?? "").slice(at + (args.old_str ?? "").length) : "";
	const whole = before + text + after;
	const inNewText = { from: before.length, to: before.length + text.length };

	const conversationId = files.conversationId.toString();
	const had = referencedIn(latest ?? "");
	const limits = pictureLimits(had);
	const referenced = [...referencedIn(whole)];
	const sizes = await storedSizes(referenced, conversationId);
	const sizeOf = (sha256: string) => sizes.get(sha256) ?? 0;
	for (const sha256 of referenced) {
		if (had.has(sha256)) limits.keep(sha256, sizeOf(sha256));
	}
	// What the new text already spells out counts first: it needs no reading.
	for (const sha256 of referenced) {
		const problem = limits.add(sha256, sizeOf(sha256), fileRef(sha256));
		if (problem) return { ok: false, error: problem };
	}

	const all = picturesIn(whole);
	const pictures = all.filter(
		(p) => p.addressStart >= inNewText.from && p.addressEnd <= inNewText.to
	);
	/** The reference each address of the new text becomes; each distinct one is looked at once. */
	const refs = new Map<string, string>();
	const seen = new Set<string>();
	for (const { address } of pictures) {
		if (seen.has(address) || !address.startsWith(FILE_REF_SCHEME)) continue;
		seen.add(address);
		const problem = await badReference(address, latest, files.conversationId);
		if (problem) return { ok: false, error: problem };
		refs.set(address, address);
	}

	const branch = pictures.length
		? await branchOf(files.conversationId, files.messageId)
		: undefined;
	/** By the hash of the bytes to store. */
	const copies = new Map<string, Copy>();
	const placedNotes: string[] = [];
	const unknown = new Set<string>();

	for (const { address } of pictures) {
		if (seen.has(address)) continue;
		seen.add(address);
		const candidates = namedFile(address);
		if (candidates.length === 0) continue;
		let named: Named | undefined;
		for (const candidate of candidates) {
			if (await exists(candidate, files, branch)) {
				named = candidate;
				break;
			}
		}
		if (!named) {
			if (!candidates[0].path) {
				unknown.add(candidates[0].written);
				continue;
			}
			named = candidates[0];
		}
		const known = await peek(named, files, branch);
		if (known) {
			const problem = limits.wouldRefuse(known.sha256, known.size, named.written);
			if (problem) return { ok: false, error: problem };
		}
		const read = await readPicture(named, files, branch);
		if (!read.ok) return read;
		const sha256 = await contentHash(new Uint8Array(read.bytes).buffer);
		const problem = limits.add(sha256, read.bytes.length, read.name);
		if (problem) return { ok: false, error: problem };
		const ref = fileRef(sha256);
		copies.set(sha256, read);
		refs.set(address, ref);
		placedNotes.push(
			`picture ${named.written} is stored in the document as ${ref}; keep that reference when you change the text around it`
		);
	}

	const next = withRefs(whole, all, (p) => refs.get(p.address), inNewText);

	const notes = placedNotes;
	if (unknown.size > 0) notes.push(await unknownNote([...unknown], files));

	return {
		ok: true,
		args: update ? { ...args, new_str: next } : { ...args, content: next },
		notes,
		store: async () => {
			const stored = await storedSizes([...copies.keys()], conversationId);
			for (const [sha256, copy] of copies) {
				try {
					// An attachment is already there under its hash; a produced file expires, so it is copied.
					if (!stored.has(sha256)) {
						await writeAttachmentBytes(
							{ name: copy.storedName, type: copy.mime },
							new Uint8Array(copy.bytes).buffer,
							conversationId
						);
					}
					// So that withholding the original reaches the copy (`withholdStoredFile`).
					if (copy.source) {
						await collections.blobStore.update(
							"files",
							{ filename: `${conversationId}-${sha256}` },
							{ $addToSet: { "metadata.convertedFrom": copy.source } }
						);
					}
				} catch (err) {
					logger.warn({ err: String(err) }, "[artifact] failed to store a picture");
					return `The picture "${copy.name}" could not be stored, so the document was not changed. Retry the call.`;
				}
			}
			return undefined;
		},
	};
}

/** Why a `cerea-file:` address in new text cannot be shown; undefined when it can. */
async function badReference(address: string, latest: string | undefined, conversationId: ObjectId) {
	const sha256 = parseFileRef(address);
	const wrong = `"${address.slice(0, 90)}" is no picture of this chat. Copy the reference exactly as the document has it, or place the picture by its file name.`;
	if (!sha256) return wrong;
	if (latest?.includes(fileRef(sha256))) return undefined;
	const withheld = await withheldBytes(conversationId, sha256);
	if (withheld) return withheldMessage(withheld);
	try {
		const file = await statFile(sha256, conversationId);
		return holdable(file.mime ?? "") ? undefined : wrong;
	} catch (err) {
		const refused = err as { status?: number; body?: { message?: string } };
		if (refused.status === 403 && refused.body?.message) return refused.body.message;
		if (refused.status === 404 || refused.status === 403) return wrong;
		throw err;
	}
}

async function unknownNote(names: string[], files: Files): Promise<string> {
	const listed = await listConversationFiles(
		{ _id: files.conversationId },
		files.messageId ? { leafId: files.messageId } : {}
	);
	const pictures = listed
		.filter((file) => file.versions.some((v) => v.current && !v.withheld && placeable(v.mime)))
		.map((file) => file.name);
	const more = pictures.length - MAX_LISTED;
	const list = pictures.length
		? `Pictures of this chat: ${pictures.slice(0, MAX_LISTED).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`
		: "This chat has no pictures.";
	return `no picture is shown for ${names.map((n) => JSON.stringify(n)).join(", ")}: no file of that name in this chat, so the address stays as written, and Word and PDF exports of the document are refused while it is there. ${list}`;
}
