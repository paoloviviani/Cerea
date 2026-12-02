/**
 * Files the browser downloaded go into the conversation (ADR 0116 §5), through the same path a
 * file a user attaches takes, once.
 *
 * Each file is written as a conversation attachment (`writeAttachment`): a document is extracted
 * there by the gateway, as the user, which is where Pystino's privacy pipelines read it
 * (ADR 0113), and a file one of them withholds is marked on its stored bytes, so no tool, sandbox
 * mount or re-extraction can read it (#193). Audio is stored as it is (no transcription: nobody
 * asked for one, and it is metered). The attachment is then listed on the assistant's message
 * with a `File` update, which is what makes it a name the document tools and the sandbox know
 * (`/mnt/data/<name>`); a withheld file is listed too, marked, and reported to the chat model as
 * withheld, never as saved. Nothing is stored twice.
 */

import type { ObjectId } from "mongodb";
import { logger } from "$lib/server/logger";
import { writeAttachmentBytes } from "$lib/server/files/uploadFile";
import { withheldMessage } from "$lib/server/files/downloadFile";
import { safeFileName, savedNote, notSavedNote } from "$lib/server/mcp/resultFiles";
import { MessageUpdateType, type MessageFileUpdate } from "$lib/types/MessageUpdate";
import { DEFAULT_MAX_FILE_BYTES, type DownloadResult } from "./contract";
import { overLimit } from "./fileTransfer";
import { browserFileMemory, fileMemoryBudget } from "./byteBudget";
import type { BrowseFile } from "./loop";

export interface SaveDownloadsContext {
	conversationId: ObjectId;
	/** The user's gateway token: reading a document is metered to them, like an attachment. */
	token?: string;
	/** Where the `File` update goes, so the file is listed on the message. */
	emitFile?: (update: MessageFileUpdate) => void;
	/** The deployment's limit for one file (bytes); the default, 100 MB, when absent. */
	maxBytes?: number;
	/**
	 * Ends the wait for memory (the task's abort and the time left): a file that waits is not saved
	 * when this fires, and nothing is held for it.
	 */
	signal?: AbortSignal;
	/** Test seam: the process-wide byte budget (default: the real one). */
	budget?: typeof browserFileMemory;
	/** Test seam. */
	attach?: typeof writeAttachmentBytes;
}

/** The buffer's own ArrayBuffer when it is exactly that (a pulled file is: no copy), else a copy of its bytes. */
function arrayBufferOf(bytes: Buffer): ArrayBuffer {
	if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
		return bytes.buffer as ArrayBuffer;
	}
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function saveBrowserDownloads(
	captured: DownloadResult["files"],
	ctx: SaveDownloadsContext,
	/**
	 * Pulls one listed file whole from the runtime, checked against its size and sha256 (ADR 0133).
	 * One file at a time per task, and the bytes of every file in flight in this process are held
	 * under one budget (`byteBudget.ts`): a pull waits for room, and the room is given back once the
	 * file is stored (or failed).
	 */
	pull?: (file: DownloadResult["files"][number]) => Promise<Buffer>
): Promise<BrowseFile[]> {
	const attach = ctx.attach ?? writeAttachmentBytes;
	const maxBytes = ctx.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
	const out: BrowseFile[] = [];
	for (const file of captured) {
		const name = safeFileName(file.name) || "download";
		if (file.base64 === undefined && file.id === undefined) {
			out.push({
				name,
				size: file.size,
				saved: false,
				note: notSavedNote(file.skipped ?? "the browser left it out"),
			});
			continue;
		}
		// Checked on the size the runtime listed, before a byte is asked for or allocated.
		const announced =
			file.base64 !== undefined ? Math.floor((file.base64.length * 3) / 4) : file.size;
		if (announced > maxBytes) {
			out.push({
				name,
				size: file.size,
				saved: false,
				note: notSavedNote(overLimit(announced, maxBytes)),
			});
			continue;
		}
		// Room for the buffer first (an inline file is already in memory: it is not counted).
		let release: (() => void) | undefined;
		if (file.base64 === undefined) {
			try {
				release = await (ctx.budget ?? browserFileMemory).acquire(
					announced,
					fileMemoryBudget(maxBytes),
					ctx.signal
				);
			} catch (err) {
				out.push({
					name,
					size: file.size,
					saved: false,
					note: notSavedNote(
						ctx.signal?.aborted
							? "stopped while waiting for memory"
							: err instanceof Error
								? err.message
								: "it did not arrive"
					),
				});
				continue;
			}
		}
		try {
			out.push(await pullAndStore(file, name));
		} finally {
			release?.();
		}
	}
	return out;

	async function pullAndStore(
		file: DownloadResult["files"][number],
		name: string
	): Promise<BrowseFile> {
		let bytes: Buffer;
		try {
			if (file.base64 !== undefined) bytes = Buffer.from(file.base64, "base64");
			else if (pull) bytes = await pull(file);
			else throw new Error("the file cannot be read from the browser here");
		} catch (err) {
			logger.warn({ err: String(err), name }, "browse_download_not_pulled");
			return {
				name,
				size: file.size,
				saved: false,
				note: notSavedNote(err instanceof Error ? err.message : "it did not arrive"),
			};
		}
		try {
			const attached = await attach(
				{ name, type: file.mime },
				arrayBufferOf(bytes),
				ctx.conversationId.toString(),
				ctx.token,
				undefined,
				{ skipTranscription: true, maxBytes }
			);
			if (attached.type === "hash") {
				ctx.emitFile?.({
					type: MessageUpdateType.File,
					name,
					sha: attached.value,
					mime: attached.mime,
					...(attached.withheld ? { withheld: attached.withheld } : {}),
				});
			}
			if (attached.withheld) {
				return {
					name,
					size: bytes.byteLength,
					saved: false,
					note: `[a file named ${name} was downloaded and is withheld: ${withheldMessage(attached.withheld)}]`,
				};
			}
			return {
				name,
				size: bytes.byteLength,
				saved: true,
				note: savedNote(name, bytes.byteLength),
			};
		} catch (err) {
			logger.warn({ err: String(err), name }, "browse_download_not_saved");
			return {
				name,
				size: bytes.byteLength,
				saved: false,
				note: notSavedNote(err instanceof Error ? err.message : "the store failed"),
			};
		}
	}
}
