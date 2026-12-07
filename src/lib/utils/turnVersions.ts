import type { Message } from "$lib/types/Message";

/**
 * At most one version per assistant turn, for every file and artifact (ADR 0135 decision 3).
 *
 * Within one assistant answer, all writes by the assistant to the same file or artifact are
 * one version: the first write of the answer makes it, later writes update it, and it is
 * final when the answer ends. A turn is the assistant message that is being generated (a
 * regenerate is a new message, so a new turn); a sub-agent runs inside its parent's answer,
 * so its writes carry the parent's message id and fall under the same rule.
 *
 * This file is the ONE place that decides "new version or update the answer's own version".
 * Text artifacts (`collectArtifacts`, `resolveArtifactOp`), file artifacts
 * (`collectFileArtifacts`) and stored files (`storeDeliverable`) all ask it. A later kind of
 * version that is not an assistant write (a user's own editing session) is another
 * `VersionAuthor`, and it never joins an assistant answer's version: it extends the rule
 * here, not in its own code.
 */

/** Who made a version. Only assistant writes collapse. */
export type VersionAuthor = "assistant" | "user";

export type VersionWrite = "new" | "update-in-turn";

/** What this decision needs to know of the file's latest version. */
export interface LatestVersion {
	/** The assistant message whose write made it; absent for a version no turn made. */
	turnId?: string;
	/** Defaults to "assistant". */
	author?: VersionAuthor;
	/** Whether that answer follows the rule (`Message.oneVersionPerTurn`). */
	oneVersionPerTurn?: boolean;
}

/** The write being made. */
export interface VersionWriteRequest {
	turnId?: string;
	author?: VersionAuthor;
}

/**
 * A write makes a new version unless the file's latest version was made by this same
 * assistant turn, in which case it updates that version.
 */
export function versionWriteFor(
	latest: LatestVersion | undefined,
	write: VersionWriteRequest
): VersionWrite {
	if (!latest || !write.turnId) return "new";
	if ((write.author ?? "assistant") !== "assistant") return "new";
	if ((latest.author ?? "assistant") !== "assistant") return "new";
	if (latest.oneVersionPerTurn === false) return "new";
	return latest.turnId === write.turnId ? "update-in-turn" : "new";
}

/** Whether an assistant message follows the rule (older answers keep one version per write). */
export function followsOneVersionPerTurn(
	message: Pick<Message, "oneVersionPerTurn"> | undefined
): boolean {
	return message?.oneVersionPerTurn === true;
}
