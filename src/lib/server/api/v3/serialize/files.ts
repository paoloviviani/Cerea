/**
 * A chat's files as the published messages and events name them: by the stable ids of
 * `files/fileIds.ts`, never by stored hash, and with no bytes. Read only when something asks.
 */
import {
	listConversationFiles,
	messageAttachmentVersions,
	type ConversationFileVersion,
} from "#lib/server/files/conversationFiles.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message, MessageFile } from "#lib/types/Message.ts";
import { webFile } from "./web.ts";

interface Index {
	byId: Map<string, ConversationFileVersion>;
	byContent: Map<string, ConversationFileVersion>;
}

const contentKey = (name: string, sha256: string) => JSON.stringify([name, sha256]);

export function conversationFileRefs(conversation: Pick<Conversation, "_id">) {
	let index: Promise<Index> | undefined;
	const read = async (): Promise<Index> => {
		const files = await listConversationFiles(conversation);
		const byId = new Map<string, ConversationFileVersion>();
		const byContent = new Map<string, ConversationFileVersion>();
		for (const version of files.flatMap((file) => file.versions)) {
			byId.set(version.id, version);
			// A stored result is the better name of the same bytes than a message's copy of them.
			const key = contentKey(version.name, version.contentKey);
			if (!byContent.has(key) || !version.isAttachment) byContent.set(key, version);
		}
		return { byId, byContent };
	};

	const missed = new Set<string>();

	return {
		/** The file of this chat with exactly these bytes, if it is kept. */
		async holding(sha256: string) {
			const search = ({ byId }: Index) => {
				for (const version of byId.values()) {
					if (version.contentKey === sha256) return version;
				}
			};
			let found = search(await (index ??= read()));
			// Stored after the list was read.
			if (!found && !missed.has(sha256)) {
				found = search(await (index = read()));
				if (!found) missed.add(sha256);
			}
			return found ? { fileId: found.fileId, versionId: found.id } : {};
		},

		/** A file a run or a tool produced, or undefined when it is no longer kept. */
		async produced(name: string, sha256: string) {
			const key = contentKey(name, sha256);
			let found = (await (index ??= read())).byContent.get(key);
			// Stored after the list was read.
			if (!found && !missed.has(key)) {
				found = (await (index = read())).byContent.get(key);
				if (!found) missed.add(key);
			}
			return found ? { fileId: found.fileId, versionId: found.id } : {};
		},

		/** The files a message carries. */
		async ofMessage(message: Message, { web = false }: { web?: boolean } = {}) {
			if (!message.files?.length) return [];
			const { byId, byContent } = await (index ??= read());
			return messageAttachmentVersions(conversation._id.toString(), message).map(
				({ file, versionId }) => {
					let version = byId.get(versionId);
					// Produced files are kept with the results, not with the attachments.
					if (!version?.available && file.type === "hash") {
						version = byContent.get(contentKey(file.name, file.value)) ?? version;
					}
					return { ...published(file, version), ...(web ? { web: webFile(file) } : {}) };
				}
			);
		},
	};
}

export type FileRefs = ReturnType<typeof conversationFileRefs>;

function published(file: MessageFile, version: ConversationFileVersion | undefined) {
	const withheld = version?.withheld ?? file.withheld;
	return {
		fileId: version?.fileId,
		versionId: version?.id,
		name: file.name,
		mime: file.mime,
		size: version?.size ?? undefined,
		available: version?.available ?? false,
		withheld,
		pages: file.extracted?.pages || undefined,
		durationSeconds: file.audio?.durationSeconds,
		extractionError: file.extractionError?.kind,
		extractionReason: file.extractionError?.reason,
		readerModel: file.readerModel,
		readerFallback: file.readerFallback,
		language: file.audio?.language,
	};
}
