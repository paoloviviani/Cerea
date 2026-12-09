/**
 * A project file as the project page is given it (ADR 0137): one row of the
 * "Project files" list, which is a view over the knowledge documents of the
 * project's own space (`KnowledgeDocument.projectFile`). The id is the
 * document's own and is stable for the file's life.
 */
export interface ProjectFileView {
	id: string;
	name: string;
	mime: string;
	bytes: number;
	/** Length of the extracted text; `0` until it has been read. */
	chars: number;
	/**
	 * `pending` is being read and indexed; `ready` is searchable; `failed` carries
	 * `error` (a file whose text was read but not indexed can still be pinned).
	 */
	status: "pending" | "ready" | "failed";
	error: string | null;
	/** The full text is read, so the file can be pinned. */
	hasText: boolean;
	pinned: boolean;
	origin: "upload" | "assistant" | "migrated";
	/** The chat an assistant-written file came from; given only to the member whose chat it was. */
	chatId?: string;
	/** A display name, or "deleted user" once the account is gone. */
	addedBy: string;
	/** Whether the viewer added it. */
	mine: boolean;
	/** Whether the viewer may remove (and pin) it: its uploader, or the project's owner. */
	canManage: boolean;
	createdAt: string;
}

/** What `GET /api/v2/projects/<id>/documents` answers: the list, the pinned total and the quota. */
export interface ProjectFilesPage {
	documents: ProjectFileView[];
	/** Characters the pinned files put in every prompt. */
	usedChars: number;
	count: number;
	maxFiles: number;
	maxFileMb: number;
}
