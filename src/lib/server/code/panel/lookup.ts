/**
 * Looks a workspace or a reply target up on the machine a route is already scoped to.
 */
import type { MachineLink } from "#lib/server/code/machines.ts";
import type { Workspace } from "#lib/types/machineProtocol.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { callOp, opRefusal } from "./errors.ts";
import { refuse } from "./refusal.ts";

export async function resolveWorkspace(link: MachineLink, workspaceId: string): Promise<Workspace> {
	const { workspaces } = await callOp(() => link.workspaceList());
	const found = workspaces.find((workspace) => workspace.id === workspaceId);
	if (!found) refuse(404, "not_found", "No such workspace on this computer.");
	return found;
}

/** Where an approval/question reply goes: the watched session itself, or
 * — for a subagent's ask, labelled with the child's session id by the
 * stream bridge — that child. The child must live on this same machine
 * (a `session.get` through this same link, already scoped to the caller's
 * paired device, proves it); anything else 404s rather than reaching
 * across to a session this route was never asked about. */
export async function resolveReplyTarget(
	link: MachineLink,
	parentSessionId: string,
	childSessionId: string | undefined
): Promise<string> {
	if (!childSessionId || childSessionId === parentSessionId) return parentSessionId;
	// For the web, any failure is a 404 — this route asked about a session it was never shown, not
	// a malformed op. An app is told why: a card still waiting while its computer sleeps must not
	// look like one that is gone.
	try {
		const { session } = await link.sessionGet({ sessionId: childSessionId });
		return session.id;
	} catch (err) {
		const sentence = "No such session on this computer.";
		const why = err instanceof OpError ? opRefusal(err) : undefined;
		const code = why?.code ?? "upstream_error";
		refuse(404, code, sentence, { detail: code === "not_found" ? sentence : why?.detail });
	}
}
