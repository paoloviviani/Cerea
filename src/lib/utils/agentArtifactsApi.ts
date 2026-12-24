import { base } from "#lib/utils/base.ts";

/**
 * The browser's side of agent artifacts (ADR 0150 item 3): the copies Cerea keeps of files an agent
 * showed, served by `/api/v2/code/artifacts`. The copies are Cerea's own, so listing and reading
 * them needs no computer.
 */

export interface AgentArtifactVersion {
	/** Names this version, as a public link does (`agentVersionId`). */
	id?: string;
	sha256: string;
	size: number;
	mime: string;
	/** `user`: the user's own edit, written back to the computer (ADR 0150 item 4). */
	author: "agent" | "user";
	turn?: string;
	at: string;
	/** The revision Cerea read on the computer, and the one the agent showed. */
	revision?: string;
	shownRevision?: string;
	callId?: string;
	/** Every show this copy stands for. */
	callIds?: string[];
	/** The file was not at the shown revision when it was copied. */
	changedSinceShown: boolean;
	/** The files kept with a page, beside the main one. */
	files?: { relPath: string; size: number }[];
}

export interface AgentArtifact {
	id: string;
	path: string;
	versions: AgentArtifactVersion[];
}

export type NotKeptReason = "too_large" | "cap";

export type CopyAnswer =
	| { copied: true; artifact: AgentArtifact }
	| { copied: false; reason: NotKeptReason | "unsupported" | "unavailable" | "refused" };

const root = () => `${base}/api/v2/code/artifacts`;

export async function listAgentArtifacts(
	deviceId: string,
	sessionId: string
): Promise<{ machine: string; artifacts: AgentArtifact[] }> {
	const res = await fetch(
		`${root()}?${new URLSearchParams({ device: deviceId, session: sessionId })}`
	);
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return (await res.json()) as { machine: string; artifacts: AgentArtifact[] };
}

export interface CopyRequest {
	device: string;
	workspaceId: string;
	sessionId: string;
	path: string;
	/** The `show_user` call: the server reads the kind, revision and turn from the computer's own record of it. */
	callId: string;
	sources?: string[];
}

export async function copyAgentFile(request: CopyRequest): Promise<CopyAnswer> {
	const res = await fetch(root(), {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(request),
	});
	// 404: the server will not keep this show (not one the computer lists, or the feature is off); it
	// would say so again, so the caller remembers it. Any other failure may pass.
	if (res.status === 404) return { copied: false, reason: "refused" };
	if (!res.ok) return { copied: false, reason: "unavailable" };
	return (await res.json()) as CopyAnswer;
}

/** Where a version's main file is served, or with `file` one of a page's files. */
export function agentVersionUrl(artifactId: string, sha256: string, file?: string): string {
	return `${root()}/${artifactId}/${sha256}${file ? `?file=${encodeURIComponent(file)}` : ""}`;
}

/**
 * `kept`: the digests of the versions the server holds after the prune; `keptShared`: how many
 * older versions stayed because they have an active share link.
 */
export async function pruneAgentArtifact(
	artifactId: string
): Promise<{ deleted: number; keptShared: number; kept: string[] }> {
	const res = await fetch(`${root()}/${artifactId}/prune`, { method: "POST" });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return (await res.json()) as { deleted: number; keptShared: number; kept: string[] };
}

/** Why an edit was not written back to the computer (ADR 0150 item 4). */
export type EditFailure =
	| "conflict"
	| "offline"
	| "disabled"
	| "secret"
	| "too_large"
	| "cap"
	| "unsupported"
	| "failed"
	/** The computer has the edit, Cerea did not record it: the way on is the file as it is there. */
	| "not_recorded";

export type SaveEditAnswer =
	| { saved: true; artifact: AgentArtifact }
	| { saved: false; unchanged: true }
	| { saved: false; reason: EditFailure };

const FAILURES: readonly string[] = [
	"conflict",
	"offline",
	"disabled",
	"secret",
	"too_large",
	"cap",
	"unsupported",
	"not_recorded",
];

/**
 * Write the user's edit of a copy back to the computer, as a `user` version. `baseSha256` is the
 * version the editing session started from (the newest then, and for its later saves the one the
 * last save made): the server guards the write with its revision, so a file that changed on the
 * computer, or a copy that arrived since, is a `conflict` and is never overwritten. `session` names
 * one editing session: its saves are one version.
 */
export async function saveAgentEdit(
	artifactId: string,
	edit: { baseSha256: string; content: string; session: string }
): Promise<SaveEditAnswer> {
	let res: Response;
	try {
		res = await fetch(`${root()}/${artifactId}/edit`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(edit),
		});
	} catch {
		return { saved: false, reason: "failed" };
	}
	const body = (await res.json().catch(() => null)) as {
		saved?: boolean;
		unchanged?: boolean;
		reason?: string;
		artifact?: AgentArtifact;
	} | null;
	if (res.ok && body?.saved === true && body.artifact)
		return { saved: true, artifact: body.artifact };
	if (res.ok && body?.reason === "unchanged") return { saved: false, unchanged: true };
	const reason = body?.reason;
	return {
		saved: false,
		reason: reason && FAILURES.includes(reason) ? (reason as EditFailure) : "failed",
	};
}
