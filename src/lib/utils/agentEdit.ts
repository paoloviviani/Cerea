import { m } from "#lib/paraglide/messages.js";
import { agentEditKindOf, hasMixedLineEndings, AGENT_COPY_TEXT_MAX } from "#lib/utils/agentCopy.ts";
import type { AgentEditKind } from "#lib/utils/agentCopy.ts";
import type { AgentArtifact, EditFailure } from "#lib/utils/agentArtifactsApi.ts";
import { csvRoundTrips } from "#lib/utils/csv.ts";

/**
 * What the artifact panel asks of the agent view to edit a file an agent showed and write it back
 * to the computer (ADR 0150 item 4). The panel keeps the chat's editors (the Markdown editor, the
 * table grid); this is the other end of their save, in place of the chat's artifact-edit protocol.
 */
export interface AgentEditHooks {
	/**
	 * What the version open (1-based) is edited as, or null when Edit is not offered: it must be
	 * the newest version and a copy Cerea holds, a kind that is edited, and the computer must
	 * allow writing files (the deployment's switch, galopin and the machine's policy).
	 */
	canEdit(identifier: string, version: number): AgentEditKind | null;
	/**
	 * Write the whole file as edited; `session` is the editor's own, the same for every save of one
	 * editing session, and `baseVersionId` the version the edit is of (see `baseVersion`, then the answer of the
	 * save before). Resolves with the version the next save of the session is based on (the same one
	 * when nothing changed) once the write landed and the new version is in the list; throws an
	 * `AgentEditRefused` when it did not (the editor stays open with the user's changes).
	 */
	save(
		identifier: string,
		content: string,
		session: string,
		baseVersionId: string
	): Promise<string>;
	/**
	 * The id of the copy the version open is (1-based), read when an editor or grid opens: every
	 * save of that editing session is guarded by it (the first) or by what the last save answered,
	 * never by whatever copy is the newest by then. Null when there is none.
	 */
	baseVersion(identifier: string, version: number): string | null;
	/**
	 * Why Edit is not offered where it would be but for the file itself: `csv` for a table the grid
	 * cannot write back unchanged (another dialect, ragged rows). Null otherwise.
	 */
	editNote(identifier: string, version: number): AgentEditNote | null;
	/** Read the file as it is on the computer now (after a conflict): it opens as the newest version. */
	reload(identifier: string): Promise<void>;
}

export type AgentEditNote = "csv";

export class AgentEditRefused extends Error {
	constructor(readonly reason: EditFailure) {
		super(reason);
		this.name = "AgentEditRefused";
	}
}

/** What a refused save says, in plain words (nothing is queued, nothing is overwritten). */
export function agentEditMessage(reason: EditFailure): string {
	switch (reason) {
		case "conflict":
			return m["code.present.edit.conflict"]();
		case "offline":
			return m["code.present.edit.offline"]();
		case "disabled":
			return m["code.present.edit.disabled"]();
		case "secret":
			return m["code.present.edit.secret"]();
		case "too_large":
			return m["code.present.edit.too_large"]({ size: AGENT_COPY_TEXT_MAX / (1024 * 1024) });
		case "cap":
			return m["code.present.edit.cap"]();
		case "unsupported":
			return m["code.present.edit.unsupported"]();
		case "not_recorded":
			return m["code.present.edit.not_recorded"]();
		default:
			return m["code.present.edit.failed"]();
	}
}

/**
 * Whether the version open of a shown file is edited, and as what (ADR 0150 item 4). The kind
 * comes from the path. It must be the newest copy Cerea holds, with the revision that guards the
 * write, and no later version after the copies: the "current file" read from the computer has no
 * copy to guard a write with. `writable` is the gate on writing files at all (the deployment's
 * switch, galopin implementing it and the machine's policy: `fileSaveBlock`).
 *
 * The file itself must also survive being edited and written back: its text must be valid UTF-8
 * (the server refuses any other encoding, and the browser's reading of it is lossy), and a table
 * must round-trip through the grid (`csvRoundTrips`). `text` is the copy's text once read; until
 * then nothing is offered.
 */
export function agentEditCheck(input: {
	path: string;
	/** 1-based, as the panel numbers versions: the copies first, then the computer's current file. */
	versionNumber: number;
	copy: AgentArtifact | undefined;
	/** How many versions the panel lists for the file. */
	listed: number;
	writable: boolean;
	/** The open copy's text as read back from Cerea, and whether that reading was lossy. */
	text: { text: string; lossy?: boolean; failed?: boolean } | undefined;
}): { kind: AgentEditKind | null; note: AgentEditNote | null } {
	const none = { kind: null, note: null };
	if (!input.writable) return none;
	const kind = agentEditKindOf(input.path);
	const { copy, text } = input;
	if (!kind || !copy || input.versionNumber !== copy.versions.length) return none;
	if (input.listed !== copy.versions.length) return none;
	if (!copy.versions[input.versionNumber - 1]?.revision) return none;
	if (!text || text.failed || text.lossy) return none;
	if (kind === "csv" && !csvRoundTrips(text.text)) return { kind: null, note: "csv" };
	// Mixed line endings cannot be written back as the file had them (the server refuses it too).
	if (kind === "markdown" && hasMixedLineEndings(text.text)) return none;
	return { kind, note: null };
}

export function agentEditKindFor(
	input: Parameters<typeof agentEditCheck>[0]
): AgentEditKind | null {
	return agentEditCheck(input).kind;
}
