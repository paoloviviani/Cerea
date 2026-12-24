import type { ObjectId } from "bson";

export interface ConvSidebar {
	id: ObjectId | string;
	title: string;
	updatedAt: Date;
	/**
	 * When the user last really talked in it (see `Conversation.lastActivityAt`).
	 * The sidebar sorts and groups by this, falling back to `updatedAt`.
	 */
	lastActivityAt?: Date;
	model?: string;
	avatarUrl?: string | Promise<string | undefined>;
	/**
	 * The project it belongs to, if any. The sidebar tree shows a project's
	 * chats under the project, so the flat Chats branch excludes these —
	 * without it every project conversation would appear in both places.
	 */
	projectId?: string;
	/** The user typed this title (a rename): it is never regenerated. */
	titleByUser?: true;
	/** When it was archived: the order of the Archived list. */
	archivedAt?: Date;
	/** A scheduled run answered in it and it has not been opened since. */
	unread?: true;
}
