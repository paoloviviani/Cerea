/**
 * Pictures the assistant puts in a native document (the `artifact` tool). The model writes
 * `![alt](chart.png)`, naming a file of the chat; the document stores the same reference the
 * editor's pictures use (`cerea-file:<sha256>`, `utils/documentFiles.ts`). Only addresses are
 * rewritten, to a hash: alt text and title stay exactly as written. An AVIF file is converted first
 * (the editor and the exports do not take it), so its reference is the converted bytes' hash.
 */
import type { ObjectId } from "mongodb";
import { fileTypeFromBuffer } from "file-type";
import { logger } from "#lib/server/logger.ts";
import { branchOf, withheldAttachmentNamed } from "#lib/server/execution/fileVersions.ts";
import { listConversationFiles } from "#lib/server/files/conversationFiles.ts";
import { statFile, storedSizes } from "#lib/server/files/downloadFile.ts";
import { contentHash, writeAttachmentBytes } from "#lib/server/files/uploadFile.ts";
import {
	MAX_PICTURES,
	MAX_PICTURE_BYTES,
	MAX_TOTAL_PICTURE_BYTES,
	pictureReferences,
} from "#lib/server/documents/nativeExport.ts";
import {
	findConversationFile,
	listFileVersions,
} from "#lib/server/textGeneration/builtinTools/conversationFiles.ts";
import {
	FILE_REF_SCHEME,
	PICTURE_MIMES,
	fileRef,
	findPictures,
	parseFileRef,
	type PictureSpan,
} from "#lib/utils/documentFiles.ts";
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

/**
 * `oldStr` as the document has it: unchanged when it occurs in `latest`, otherwise with the file
 * names of its pictures turned into the references placed for them. Stores nothing.
 */
export async function nameOldPictures(latest: string, oldStr: string, files: Files) {
	if (latest.includes(oldStr)) return oldStr;
	const branch = await branchOf(files.conversationId, files.messageId);
	let out = oldStr;
	// Last first, so the earlier offsets stay good.
	for (const picture of findPictures(oldStr).reverse()) {
		for (const named of namedFile(picture.address)) {
			const listing = await listFileVersions(files.conversationId, named.name, branch, true);
			// Any version of the name may be the one that was placed.
			const placed = listing?.versions.filter((v) => latest.includes(fileRef(v.sha256))) ?? [];
			const version = placed.find((v) => v.current) ?? placed.at(-1);
			if (!version) continue;
			out =
				out.slice(0, picture.addressStart) +
				fileRef(version.sha256) +
				out.slice(picture.addressEnd);
			break;
		}
	}
	return out;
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

/**
 * The call's new text (`content`, or `new_str` of an update whose `old_str` occurs once in
 * `latest`) with the pictures it names by file turned into stored references. Nothing is stored
 * until `store` is called. Limits are checked against the document as it would be after the call,
 * and only when it gains a picture.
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
	const pictures = findPictures(before + text + after).filter(
		(p) => p.addressStart >= before.length && p.addressEnd <= before.length + text.length
	);

	const conversationId = files.conversationId.toString();
	const branch = pictures.length
		? await branchOf(files.conversationId, files.messageId)
		: undefined;
	const swaps: Array<PictureSpan & { ref: string }> = [];
	/** By the hash of the bytes to store; `name` is the chat's file, `storedName` the copy's. */
	const copies = new Map<
		string,
		{ name: string; storedName: string; mime: string; bytes: Buffer }
	>();
	/** AVIF files converted in this call, by the file's own hash. */
	const converted = new Map<string, Awaited<ReturnType<typeof convertAvif>>>();
	const placedNotes = new Map<string, string>();
	const unknown = new Set<string>();

	for (const picture of pictures) {
		const { address } = picture;
		if (address.startsWith(FILE_REF_SCHEME)) {
			const problem = await badReference(address, latest, files.conversationId);
			if (problem) return { ok: false, error: problem };
			continue;
		}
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
		const file = await findConversationFile(files.conversationId, named.name, {
			source: named.source,
			...(branch ? { branch } : {}),
		});
		if (!file.ok) return { ok: false, error: `Picture "${named.written}": ${file.error}` };
		let mime: string | undefined = (await fileTypeFromBuffer(new Uint8Array(file.bytes)))?.mime;
		if (!mime || !placeable(mime)) {
			return {
				ok: false,
				error: `Picture "${named.written}" is not a PNG, JPEG, GIF, WebP or AVIF image, so it cannot go in a document. Convert it to PNG with code first, then place the PNG.`,
			};
		}
		let { bytes } = file;
		let storedName = file.name;
		if (mime === "image/avif") {
			const source = await contentHash(new Uint8Array(bytes).buffer);
			if (!converted.has(source)) converted.set(source, await convertAvif(bytes));
			const made = converted.get(source);
			if (!made) {
				return {
					ok: false,
					error: `Picture "${named.written}" could not be read; the AVIF file may be damaged.`,
				};
			}
			({ bytes, mime } = made);
			storedName = `${file.name.replace(/\.avif$/i, "")}.${made.ext}`;
		}
		const sha256 = await contentHash(new Uint8Array(bytes).buffer);
		const ref = fileRef(sha256);
		copies.set(sha256, { name: file.name, storedName, mime, bytes });
		swaps.push({ ...picture, ref });
		placedNotes.set(
			address,
			`picture ${named.written} is stored in the document as ${ref}; keep that reference when you change the text around it`
		);
	}

	let next = text;
	for (const swap of swaps.reverse()) {
		next =
			next.slice(0, swap.addressStart - before.length) +
			swap.ref +
			next.slice(swap.addressEnd - before.length);
	}

	const problem = await overLimits(latest ?? "", before + next + after, copies, conversationId);
	if (problem) return { ok: false, error: problem };

	const notes = [...placedNotes.values()];
	if (unknown.size > 0) notes.push(await unknownNote([...unknown], files));

	return {
		ok: true,
		args: update ? { ...args, new_str: next } : { ...args, content: next },
		notes,
		store: async () => {
			const stored = await storedSizes([...copies.keys()], conversationId);
			for (const [sha256, copy] of copies) {
				// An attachment is already there under its hash; a produced file expires, so it is copied.
				if (stored.has(sha256)) continue;
				try {
					await writeAttachmentBytes(
						{ name: copy.storedName, type: copy.mime },
						new Uint8Array(copy.bytes).buffer,
						conversationId
					);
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

/** The exports' own limits, applied only to a call that adds a picture. */
async function overLimits(
	latest: string,
	next: string,
	copies: ReadonlyMap<string, { name: string; bytes: Buffer }>,
	conversationId: string
): Promise<string | undefined> {
	const had = new Set(pictureReferences(latest));
	const refs = pictureReferences(next);
	const added = refs.flatMap((ref) => (had.has(ref) ? [] : (parseFileRef(ref) ?? [])));
	if (added.length === 0) return undefined;
	if (refs.length > MAX_PICTURES) {
		return `A document takes at most ${MAX_PICTURES} pictures; this would make ${refs.length}. Leave some out.`;
	}
	const hashes = refs.flatMap((ref) => parseFileRef(ref) ?? []);
	const stored = await storedSizes(
		hashes.filter((sha256) => !copies.has(sha256)),
		conversationId
	);
	const sizeOf = (sha256: string) => copies.get(sha256)?.bytes.length ?? stored.get(sha256) ?? 0;
	const large = added.find((sha256) => sizeOf(sha256) > MAX_PICTURE_BYTES);
	if (large) {
		return `A picture in a document can be at most ${megabytes(MAX_PICTURE_BYTES)}. Make "${copies.get(large)?.name ?? fileRef(large)}" smaller with code first.`;
	}
	const total = hashes.reduce((sum, sha256) => sum + sizeOf(sha256), 0);
	if (total > MAX_TOTAL_PICTURE_BYTES) {
		return `The pictures of a document can be at most ${megabytes(MAX_TOTAL_PICTURE_BYTES)} together. Make them smaller with code, or leave some out.`;
	}
	return undefined;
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
