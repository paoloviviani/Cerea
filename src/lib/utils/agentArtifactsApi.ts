import type { z } from "zod";
import type {
	copyAgentArtifactEndpoint,
	createAgentArtifactVersionEndpoint,
	deleteOlderAgentArtifactVersionsEndpoint,
	listAgentArtifactsEndpoint,
} from "#lib/api/v3/artifacts.ts";
import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
import { base } from "#lib/utils/base.ts";

/**
 * The browser's side of agent artifacts (ADR 0150 item 3): the copies Cerea keeps of files an agent
 * showed, served by `/api/v3/agents/artifacts`. The copies are Cerea's own, so listing and reading
 * them needs no computer.
 */

type Listed = z.output<typeof listAgentArtifactsEndpoint.response>["items"][number];

/** `id` names a version in addresses and requests; `sha256`, its file's digest, in share links. */
export type AgentArtifactVersion = Listed["versions"][number] & { sha256: string };

export type AgentArtifact = Omit<Listed, "versions"> & { versions: AgentArtifactVersion[] };

export type NotKeptReason = "too_large" | "cap";

export type CopyAnswer =
	| { copied: true; artifact: AgentArtifact }
	| { copied: false; reason: NotKeptReason | "unsupported" | "unavailable" | "refused" };

const withDigests = (artifact: Listed): AgentArtifact => ({
	...artifact,
	versions: artifact.versions.map((v) => ({ ...v, sha256: String(v.web?.sha256 ?? "") })),
});

export async function listAgentArtifacts(
	deviceId: string,
	sessionId: string
): Promise<{ machine: string; artifacts: AgentArtifact[] }> {
	const artifacts: AgentArtifact[] = [];
	let cursor: string | null = null;
	let machine: string;
	do {
		const params = new URLSearchParams({ computerId: deviceId, sessionId, limit: "100" });
		if (cursor) params.set("cursor", cursor);
		const page: z.output<typeof listAgentArtifactsEndpoint.response> = await apiV3(
			`/agents/artifacts?${params}`
		);
		machine = page.computerName;
		artifacts.push(...page.items.map(withDigests));
		cursor = page.nextCursor;
	} while (cursor);
	return { machine, artifacts };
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

export async function copyAgentFile({ device, ...shown }: CopyRequest): Promise<CopyAnswer> {
	let answer: z.output<typeof copyAgentArtifactEndpoint.response>;
	try {
		answer = await apiV3("/agents/artifacts", {
			method: "POST",
			body: { computerId: device, ...shown },
		});
	} catch (err) {
		if (!(err instanceof ApiV3Error)) throw err;
		// 404: the server will not keep this show (not one the computer lists, or the feature is off);
		// it would say so again, so the caller remembers it. Any other failure may pass.
		return { copied: false, reason: err.status === 404 ? "refused" : "unavailable" };
	}
	if (answer.copied && answer.artifact)
		return { copied: true, artifact: withDigests(answer.artifact) };
	return {
		copied: false,
		reason: (answer.reason as NotKeptReason | "unsupported" | undefined) ?? "unavailable",
	};
}

/** Where a version's main file is served, or with `file` one of a page's files. */
export function agentVersionUrl(artifactId: string, versionId: string, file?: string): string {
	const query = file ? `?file=${encodeURIComponent(file)}` : "";
	return `${base}/api/v3/agents/artifacts/${artifactId}/versions/${versionId}/content${query}`;
}

/**
 * `keptVersionIds`: the versions the server holds after the prune; `keptShared`: how many older
 * versions stayed because they have an active share link.
 */
export function pruneAgentArtifact(
	artifactId: string
): Promise<z.output<typeof deleteOlderAgentArtifactVersionsEndpoint.response>> {
	return apiV3(`/agents/artifacts/${artifactId}/older-versions`, { method: "DELETE" });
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

const FAILURES: Partial<Record<string, EditFailure>> = {
	file_changed: "conflict",
	computer_offline: "offline",
	refused_by_computer: "disabled",
	not_supported_by_computer: "disabled",
	forbidden: "secret",
	file_too_large: "too_large",
	body_too_large: "too_large",
	limit_reached: "cap",
	unsupported_file_type: "unsupported",
};

/**
 * Write the user's edit of a copy back to the computer, as a `user` version. `baseVersionId` is the
 * version the editing session started from (the newest then, and for its later saves the one the
 * last save made): the server guards the write with its revision, so a file that changed on the
 * computer, or a copy that arrived since, is a `conflict` and is never overwritten. `session` names
 * one editing session: its saves are one version.
 */
export async function saveAgentEdit(
	artifactId: string,
	edit: { baseVersionId: string; content: string; session: string }
): Promise<SaveEditAnswer> {
	let answer: z.output<typeof createAgentArtifactVersionEndpoint.response>;
	try {
		answer = await apiV3(`/agents/artifacts/${artifactId}/versions`, {
			method: "POST",
			body: {
				baseVersionId: edit.baseVersionId,
				content: edit.content,
				editSession: edit.session,
			},
		});
	} catch (err) {
		if (!(err instanceof ApiV3Error)) return { saved: false, reason: "failed" };
		if (err.details.reason === "saving_off") return { saved: false, reason: "disabled" };
		return { saved: false, reason: FAILURES[err.code ?? ""] ?? "failed" };
	}
	if (!answer.saved) return { saved: false, unchanged: true };
	if (!answer.artifact) return { saved: false, reason: "not_recorded" };
	return { saved: true, artifact: withDigests(answer.artifact) };
}
