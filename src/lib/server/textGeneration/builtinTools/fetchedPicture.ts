import type { ObjectId } from "mongodb";
import { sha256Hex } from "#lib/server/webFetchCache.ts";
import {
	ImageTooLargeError,
	orientedSize,
	readImageMetadata,
} from "#lib/server/endpoints/images.ts";
import { branchOf } from "#lib/server/execution/fileVersions.ts";
import { storeDeliverable } from "#lib/server/execution/deliverables.ts";
import { withTurnLock } from "#lib/server/execution/turnRows.ts";
import type { FetchedPage } from "#lib/server/fetching/index.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { listFileVersions } from "./conversationFiles";
import { WEB_FETCH_TOOL_NAME } from "./fetchUrlUtils";

/** The chat a fetched picture is kept in, and for whom. */
export interface PictureOwner {
	conversationId?: ObjectId;
	userId?: ObjectId;
	messageId?: string;
}

export type KeptPicture =
	| {
			name: string;
			/** What the model is told in place of the picture. */
			note: string;
			/** Absent when the user had already attached these very bytes under this name. */
			ref?: PersistedDeliverableRef;
	  }
	| { error: string };

const MAX_STEM = 60;
/** Names tried before giving up; a chat keeps at most 200 produced files. */
const MAX_NAMES = 250;
/** What an address may end in although the file it answers with is a picture. */
const REPLACED_EXTENSION = /\.(jpe?g|jfif|png|apng|gif|webp|avif|php|aspx?|ashx|cgi|jsp)$/i;

/**
 * The name for a picture, from its address: the last part of the path, reduced to letters,
 * digits, `.`, `_` and `-` (it is outside text that later prompts repeat), without its extension:
 * the bytes decide that, as sites often answer a `.jpg` address with WebP.
 */
export function pictureStem(url: string): string {
	let last = "";
	try {
		last = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
		last = decodeURIComponent(last);
	} catch {
		// An address that does not decode keeps its raw last part.
	}
	const stem = last
		.replace(REPLACED_EXTENSION, "")
		.replace(/[^\p{L}\p{N}._-]+/gu, "-")
		.replace(/^[.-]+/, "");
	return (
		[...stem]
			.slice(0, MAX_STEM)
			.join("")
			.replace(/[.-]+$/, "") || "picture"
	);
}

/**
 * Keeps a fetched picture as a produced file of the chat, unchanged, so that every tool that
 * takes a file of the chat takes it by name.
 *
 * Another picture of the same name is another file, never a version of the first: two sites'
 * `photo.jpg` would otherwise replace each other in a document made from both. The same picture
 * fetched again keeps the name it has.
 */
export async function keepFetchedPicture(
	picture: NonNullable<FetchedPage["picture"]>,
	url: string,
	owner: PictureOwner | undefined
): Promise<KeptPicture> {
	const conversationId = owner?.conversationId;
	if (!conversationId) {
		return {
			error:
				"This address is a picture, and there is no chat here to keep it in. " +
				"Pass the address on in your answer, so that it can be fetched from the chat.",
		};
	}
	const bytes = Buffer.from(picture.bytes);
	let size: { width: number; height: number };
	try {
		size = orientedSize(await readImageMetadata(bytes, "The picture"));
	} catch (err) {
		return {
			error:
				err instanceof ImageTooLargeError
					? err.message
					: "This address answered with a picture that cannot be opened.",
		};
	}
	const stem = pictureStem(url);
	const sha256 = sha256Hex(picture.bytes);

	// One at a time in a chat: two pictures fetched together must not both find a name free.
	return withTurnLock(`${conversationId.toString()}\u0000${WEB_FETCH_TOOL_NAME}`, async () => {
		for (let n = 1; n <= MAX_NAMES; n += 1) {
			const name = `${stem}${n === 1 ? "" : `-${n}`}.${picture.ext}`;
			const taken = (await listFileVersions(conversationId, name))?.versions.find(
				(version) => version.current
			);
			if (taken && taken.sha256 !== sha256) continue;
			const kept = {
				name,
				note:
					`This address is a picture. It is now a file of this conversation: ${name} ` +
					`(${size.width} x ${size.height} px, ${Math.max(1, Math.round(bytes.byteLength / 1024))} KB). ` +
					"Use it by that name in any tool that takes a file of the conversation.",
			};
			if (taken?.origin === "attachment") {
				// Attached in another branch of the chat, it is not a file this answer can use.
				const branch = await branchOf(conversationId, owner.messageId);
				const here = await listFileVersions(conversationId, name, branch);
				if (here?.versions.some((version) => version.sha256 === sha256)) return kept;
			}
			const stored = await storeDeliverable({
				conversationId,
				...(owner.userId ? { userId: owner.userId } : {}),
				name,
				mime: picture.mime,
				bytes,
				tool: WEB_FETCH_TOOL_NAME,
				summary: `from ${url}`,
				...(owner.messageId ? { messageId: owner.messageId } : {}),
			});
			return stored.ok
				? { ...kept, ref: stored.ref }
				: { error: `The picture was fetched but could not be kept: ${stored.error}` };
		}
		return { error: "The picture was fetched but could not be kept: its name is taken." };
	});
}
