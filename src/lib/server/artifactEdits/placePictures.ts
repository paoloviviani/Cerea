/**
 * Pictures the assistant puts in a native document (the `artifact` tool). The model writes
 * `![alt](chart.png)`, naming a file of the chat; the document stores the same reference the
 * editor's pictures use (`cerea-file:<sha256>`, `utils/documentFiles.ts`). Only addresses are
 * rewritten, to a hash: alt text and title stay exactly as written. An AVIF file is converted first
 * (the editor and the exports do not take it), so its reference is the converted bytes' hash.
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
	PictureScanError,
	findPictures,
	replaceAddresses,
	type PictureSpan,
} from "#lib/server/documents/markdownPictures.ts";
import {
	findConversationFile,
	listFileVersions,
} from "#lib/server/textGeneration/builtinTools/conversationFiles.ts";
import { FILE_REF_SCHEME, PICTURE_MIMES, fileRef, parseFileRef } from "#lib/utils/documentFiles.ts";
import { MOUNT_ROOT, OUTPUT_ROOT } from "#lib/utils/execution/protocol.ts";

/** How many of the chat's pictures a note lists. */
const MAX_LISTED = 20;

/** A file of the chat that can be named: what a document holds, or AVIF, converted on placement. */
const placeable = (mime: string) => PICTURE_MIMES.has(mime) || mime === "image/avif";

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

/** `findPictures` for the assistant's text; undefined when the text is past what is parsed. */
function scan(markdown: string): PictureSpan[] | undefined {
	try {
		return findPictures(markdown, { spacedNames: true });
	} catch (err) {
		if (err instanceof PictureScanError) return undefined;
		throw err;
	}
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
	const pictures = scan(oldStr) ?? [];
	const branch = await branchOf(files.conversationId, files.messageId);
	const refs = new Map<PictureSpan, string>();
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
	return replaceAddresses(oldStr, pictures, (picture) => refs.get(picture));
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

const isData = (address: string) => /^data:/i.test(address);

/** What the document stores for an address: a chat file's hash, or a `data:` image itself. */
const storedKey = (address: string) =>
	parseFileRef(address) ?? (isData(address) ? address : undefined);

const dataSize = (address: string) =>
	Buffer.byteLength(address.slice(address.indexOf(",") + 1), "base64");

/**
 * The exports' own limits over the stored pictures the document would have (web addresses are not
 * stored and do not count), applied only when the call adds one.
 */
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

	const all = scan(before + text + after);
	const old = scan(latest ?? "");
	if (!all || !old) {
		return {
			ok: true,
			args,
			notes: [`no picture was placed: ${new PictureScanError().message}`],
			store: async () => undefined,
		};
	}
	const inNewText = (p: PictureSpan) =>
		p.addressStart >= before.length && p.addressEnd <= before.length + text.length;

	const conversationId = files.conversationId.toString();
	const had = new Set(old.flatMap((p) => storedKey(p.address) ?? []));
	const limits = pictureLimits(had);
	const inDocument = all.flatMap((p) => (storedKey(p.address) ? [p.address] : []));
	const stored = await storedSizes(
		inDocument.flatMap((address) => parseFileRef(address) ?? []),
		conversationId
	);
	const sizeOf = (address: string) =>
		isData(address) ? dataSize(address) : (stored.get(parseFileRef(address) ?? "") ?? 0);
	for (const address of inDocument) {
		const key = storedKey(address) ?? address;
		if (had.has(key)) limits.keep(key, sizeOf(address));
	}

	const pictures = all.filter(inNewText);
	/** The reference each address of the new text becomes; each distinct one is looked at once. */
	const refs = new Map<string, string>();
	const seen = new Set<string>();
	// What the new text already spells out counts first: it needs no reading.
	for (const { address } of pictures) {
		if (seen.has(address)) continue;
		if (address.startsWith(FILE_REF_SCHEME)) {
			seen.add(address);
			const problem = await badReference(address, latest, files.conversationId);
			if (problem) return { ok: false, error: problem };
			// Written back bare: `<cerea-file:...>` would not be read by the page.
			refs.set(address, address);
		}
		const key = storedKey(address);
		if (!key) continue;
		seen.add(address);
		const problem = limits.add(key, sizeOf(address), address.slice(0, 90));
		if (problem) return { ok: false, error: problem };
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

	const next = replaceAddresses(before + text + after, pictures, (p) => refs.get(p.address)).slice(
		before.length,
		// Only the new text changed, so what follows it is as long as it was.
		after.length ? -after.length : undefined
	);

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
		return PICTURE_MIMES.has(file.mime ?? "") ? undefined : wrong;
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
	return `no picture is shown for ${names.map((n) => JSON.stringify(n)).join(", ")}: no file of that name in this chat, so the address stays as written. ${list}`;
}
