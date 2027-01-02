/**
 * What the code panel's session routes and `/api/v3/agents` both do on a computer: the same
 * checks, in the same order, with the same records left.
 */
import { randomUUID } from "node:crypto";
import { error } from "@sveltejs/kit";
import { overRestore } from "#lib/server/code/scheduleStepRestore.ts";
import { autoClassesFor } from "#lib/server/agentReview.ts";
import { forgetEarlierSession } from "#lib/server/code/reusedSessionId.ts";
import { agentFeedForget, agentFeedSession } from "#lib/server/code/agentFeed.ts";
import { holdPlan, modelDrivable, modelRefusalMessage } from "#lib/server/code/agentSessions.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { releaseSession } from "#lib/server/code/chatWake.ts";
import { withoutQueued } from "#lib/server/code/sessionRemovals.ts";
import { isMachineOnline, type MachineLink } from "#lib/server/code/machines.ts";
import {
	markWithdrawn,
	recordPromptOrigin,
	recordSessionCreated,
	type PromptSource,
} from "#lib/server/code/messageOrigins.ts";
import { unseenFiles } from "#lib/server/code/promptAttachments.ts";
import type { CodeChanges, CodeDevice } from "#lib/types/CodeAgent.ts";
import {
	sessionChangesResultSchema,
	type Attachment,
	type PermissionMode,
	type Session,
} from "#lib/types/machineProtocol.ts";
import { callOp } from "./errors.ts";
import { toFileChanges } from "./mappers.ts";
import { panelRefusal, refuse } from "./refusal.ts";

type AuditEvent = Parameters<typeof recordCodeAudit>[0];

/** Every session of the computer, or of one of its folders. `partial`: a session missing here is
 * not known to be gone, because an engine did not answer or cannot list. */
export async function listSessions(
	link: MachineLink,
	workspaceId?: string
): Promise<{ sessions: Session[]; partial: boolean }> {
	const { sessions, complete, fromMemory } = await callOp(() =>
		link.sessionList(workspaceId ? { workspaceId } : {})
	);
	return {
		sessions: await withoutQueued(
			link.deviceId,
			sessions,
			workspaceId ? async () => (await callOp(() => link.sessionList())).sessions : undefined
		),
		partial: complete === false || fromMemory === true,
	};
}

/** An ACP engine sends no event for a rename, so the event feed is told here. */
export async function renameSession(link: MachineLink, sessionId: string, title: string) {
	const { session } = await callOp(() => link.sessionRename({ sessionId, title }));
	agentFeedSession(link.deviceId, session);
}

/** Refuses a model the computer may not drive, before anything is sent for it. */
export async function requireDrivable(
	link: MachineLink,
	deviceId: string,
	device: Pick<CodeDevice, "policy">,
	modelId: string,
	workspaceId: string | undefined,
	subject?: string,
	/** The session's agent; absent, the computer's default. */
	backend?: string
): Promise<void> {
	const check = await modelDrivable(link, device, modelId, workspaceId, backend);
	if (check.ok) return;
	const code =
		check.reason === "policy"
			? "refused_by_computer"
			: check.reason === "not-offered"
				? "invalid_request"
				: isMachineOnline(deviceId)
					? "upstream_error"
					: "computer_offline";
	refuse(403, code, modelRefusalMessage(check.reason, subject));
}

export async function createSession(
	link: MachineLink,
	deviceId: string,
	device: CodeDevice,
	input: {
		workspaceId: string;
		/** The agent; absent, the computer's default. */
		provider?: string;
		modeId: string;
		modelId?: string;
		title?: string;
	}
): Promise<Session> {
	if (input.modelId) {
		await requireDrivable(
			link,
			deviceId,
			device,
			input.modelId,
			input.workspaceId,
			undefined,
			input.provider
		);
	}
	const { session } = await callOp(() =>
		link.sessionCreate({
			workspaceId: input.workspaceId,
			...(input.provider ? { backend: input.provider } : {}),
			modeId: input.modeId,
			...(input.modelId ? { modelId: input.modelId } : {}),
			...(input.title ? { title: input.title } : {}),
		})
	);
	await forgetEarlierSession(device.userId, deviceId, session.id);
	// Cerea created it: the reviewer then knows no words reached it before Cerea's (ADR 0156).
	await recordSessionCreated({ userId: device.userId, deviceId, sessionId: session.id });
	try {
		return await callOp(() => holdPlan(link, session, input.modeId));
	} catch (err) {
		// Plan could not be set: the create failed, so no session is left that would not only read.
		await discardSession(link, deviceId, session.id);
		throw err;
	}
}

/** Removes a session that was just made and must not be used, as far as the computer can. */
export async function discardSession(link: MachineLink, deviceId: string, sessionId: string) {
	try {
		await link.sessionArchive({ sessionId });
		agentFeedForget(deviceId, sessionId);
	} catch {
		// The computer could not: it stays in the list, empty.
	}
}

/** The mode switch. Plan asked of an engine without a plan agent is held on Deny. */
export async function setSessionMode(
	event: AuditEvent,
	link: MachineLink,
	deviceId: string,
	sessionId: string,
	modeId: string
) {
	// Plan narrows what the session may do like a step does (`code/relay/policy.ts`). It is recorded
	// first, so a computer that refuses it or never answers does not go on as if it was not chosen.
	const record = () =>
		recordCodeAudit(event, { action: "session.mode", deviceId, sessionId, mode: modeId });
	if (modeId === "plan") await record();
	const apply = () =>
		callOp(async () => {
			const { session } = await link.sessionSetMode({ sessionId, modeId });
			if (modeId === "plan") await holdPlan(link, session, modeId);
		});
	// The user's choice stands over one a scheduled run had to put back.
	const user = event.locals.user;
	await (user ? overRestore(user._id, deviceId, sessionId, { mode: modeId }, apply) : apply());
	if (modeId !== "plan") await record();
}

export async function setSessionModel(
	link: MachineLink,
	deviceId: string,
	device: CodeDevice,
	sessionId: string,
	modelId: string
): Promise<void> {
	// The offer is per workspace: check the model against the session's own.
	const { session } = await callOp(() => link.sessionGet({ sessionId }));
	await requireDrivable(
		link,
		deviceId,
		device,
		modelId,
		session.workspaceId,
		undefined,
		session.backend
	);
	await callOp(() => link.sessionSetModel({ sessionId, modelId }));
}

/** The session's blanket: Deny / Ask / Allow, until changed; Auto is `ask` with `auto`. The
 * machine decides what that means. Audited by session and mode, refused or sent. */
export async function setPermissionMode(
	event: AuditEvent,
	link: MachineLink,
	deviceId: string,
	sessionId: string,
	input: { mode: PermissionMode; auto?: boolean }
): Promise<void> {
	const auto = input.mode === "ask" && input.auto === true;
	const audit = {
		action: "permission.mode",
		deviceId,
		sessionId,
		mode: auto ? "auto" : input.mode,
	};
	const owner = event.locals.user;
	if (auto && !owner) error(401, "Login required");
	const autoClasses = auto && owner ? await autoClassesFor(owner._id, link.deviceId) : undefined;
	const chosen = { permissionMode: input.mode, ...(autoClasses ? { autoClasses } : {}) };
	const apply = () =>
		callOp(() =>
			link.sessionSetPermissionMode({
				sessionId,
				mode: input.mode,
				...(autoClasses ? { autoClasses } : {}),
			})
		);
	try {
		await (owner ? overRestore(owner._id, deviceId, sessionId, { step: chosen }, apply) : apply());
	} catch (err) {
		await recordCodeAudit(event, { ...audit, outcome: "refused" });
		throw err;
	}
	await recordCodeAudit(event, { ...audit, outcome: "sent" });
}

/** What a prompt or a command is sent with. */
interface Sending {
	/** The `clientMessageId` the sender chose; a fresh one otherwise. */
	messageId?: string;
	/** The app sign-in that sent it; absent for the web interface. */
	appSignInId?: string;
	/** Whether the composer saw pasted or quoted text (ADR 0156); absent when nothing tracked it. */
	pasted?: boolean;
	/** Send although the session may be open in a terminal: the user chose to. */
	force?: boolean;
	/** The files that travel with it, read only once nothing else would refuse the send. */
	attachments: () => Promise<Attachment[]>;
}

/** What the reviewer is told of a prompt the user wrote, besides its text (ADR 0156). */
function ownWords(
	origin: "typed" | "command",
	input: Sending,
	attachments: Attachment[]
): PromptSource {
	const files = unseenFiles(attachments);
	return {
		origin,
		appSignInId: input.appSignInId,
		files,
		pictures: attachments.length - files,
		...(input.pasted === undefined ? {} : { pasted: input.pasted }),
	};
}

/** Withdraws a follow-up that still waits for the running turn (capability `queue`): `messageId` is
 * the id it was sent with. A prompt already sent is a 404, as with a machine that cannot. */
export async function withdrawPrompt(
	link: MachineLink,
	deviceId: string,
	device: CodeDevice,
	sessionId: string,
	messageId: string
): Promise<void> {
	await callOp(() => link.sessionDequeue({ sessionId, id: messageId }));
	// Only once the machine has let it go: its absence from the transcript then means nothing is
	// missing from what the reviewer reads (ADR 0156).
	await markWithdrawn({ userId: device.userId, deviceId, sessionId }, messageId);
}

/** A message the user typed. Answers the id it was sent with. */
export async function promptSession(
	link: MachineLink,
	deviceId: string,
	device: CodeDevice,
	sessionId: string,
	input: Sending & { text: string }
): Promise<string> {
	const attachments = await input.attachments();
	// The user typed it: recorded before the send, so the reviewer of this session's asks can
	// tell the user's words from a model's (ADR 0156). Never the text.
	const clientMessageId = input.messageId ?? randomUUID();
	await recordPromptOrigin(
		{ userId: device.userId, deviceId, sessionId },
		clientMessageId,
		ownWords("typed", input, attachments)
	);
	try {
		await callOp(() =>
			link.sessionPrompt({
				sessionId,
				text: input.text,
				clientMessageId,
				...(attachments.length ? { attachments } : {}),
				...(input.force ? { force: true } : {}),
			})
		);
	} catch (err) {
		// Refused before it was sent: nothing of this message is in the session.
		if (panelRefusal(err)?.code === "open_elsewhere") {
			await markWithdrawn({ userId: device.userId, deviceId, sessionId }, clientMessageId);
		}
		throw err;
	}
	await releaseSession(device.userId, deviceId, sessionId);
	return clientMessageId;
}

/**
 * A slash command run (PROTOCOL.md §6 session.command): accepted at once, the turn streams as
 * events. The machine owns every gate (the shell veto, fileDeny, the model policy, the
 * agent-escalation rule) and answers not_found / conflict / forbidden / invalid, which callOp maps
 * onto their statuses. This side re-lists once so its own audit row can carry the command's origin
 * and shell fact, and never its arguments; a name the machine no longer lists is refused here with
 * the same not_found the machine would give.
 */
export async function runSessionCommand(
	event: AuditEvent,
	link: MachineLink,
	deviceId: string,
	device: CodeDevice,
	sessionId: string,
	input: Sending & { name: string; arguments: string; templateHash?: string }
): Promise<string> {
	const listed = await callOp(() => link.backendCommands({ sessionId }));
	const command = listed.commands.find((candidate) => candidate.name === input.name);
	if (!command) refuse(404, "not_found", `No command named "${input.name}" on this machine.`);
	// Wire-null and field-absent both mean unknown: the machine never affirmed anything about this
	// command's shell.
	const shell = command.shell == null ? "unknown" : command.shell ? "true" : "false";
	const auditCommand = (outcome: string) =>
		recordCodeAudit(event, {
			action: "code.command",
			deviceId,
			name: command.name,
			origin: command.origin ?? "unknown",
			shell,
			outcome,
		});
	const attachments = await input.attachments();
	// The user ran it: `/name arguments` is theirs, the expanded template is not. A distinct
	// origin: the reviewer counts it only on a message the machine marked as a command, and then
	// reads the marker's `/name arguments` (ADR 0156).
	const commandMessageId = input.messageId ?? randomUUID();
	const where = { userId: device.userId, deviceId, sessionId };
	await recordPromptOrigin(where, commandMessageId, ownWords("command", input, attachments));
	try {
		await callOp(() =>
			link.sessionCommand({
				sessionId,
				name: input.name,
				arguments: input.arguments,
				clientMessageId: commandMessageId,
				...(input.templateHash ? { templateHash: input.templateHash } : {}),
				...(attachments.length ? { attachments } : {}),
				...(input.force ? { force: true } : {}),
			})
		);
	} catch (err) {
		// The row records the refusal too. callOp already mapped the machine's OpError onto its HTTP
		// status by now, so the outcome reads back off the status (SvelteKit's HttpError carries it).
		const status =
			typeof err === "object" && err !== null && "status" in err
				? (err as { status?: unknown }).status
				: undefined;
		// The machine refused it: nothing of this message is in the session. Not after an error or a
		// timeout, when it may have gone through.
		if (status === 403 || status === 404 || status === 409) {
			await markWithdrawn(where, commandMessageId);
		}
		await auditCommand(
			status === 409
				? "conflict"
				: status === 403
					? "forbidden"
					: status === 404
						? "not_found"
						: status === 400
							? "invalid"
							: "error"
		);
		throw err;
	}
	await auditCommand("run");
	return commandMessageId;
}

/** What the agent changed in one turn, or in the session without `messageId` (§6
 * session.changes). A galopin without the capability answers the checkout's uncommitted changes,
 * flagged `legacy`, so the review still lists files and says to update. */
export async function sessionChanges(
	link: MachineLink,
	device: CodeDevice,
	sessionId: string,
	messageId: string | undefined
): Promise<CodeChanges> {
	if (device.machine?.capabilities.sessionChanges !== true) {
		const { files } = await callOp(() => link.sessionDiff({ sessionId }));
		return {
			source: "uncommitted",
			scope: "workspace",
			running: false,
			legacy: true,
			files: toFileChanges(files),
		};
	}
	const raw = await callOp(() => link.sessionChanges({ sessionId, messageId }));
	const parsed = sessionChangesResultSchema.safeParse(raw);
	if (!parsed.success) {
		refuse(502, "upstream_error", "The machine sent a change list this version cannot read.");
	}
	const res = parsed.data;
	return {
		source: res.source,
		scope: res.scope,
		running: res.running === true,
		files: toFileChanges(res.files ?? []),
		...(res.since ? { since: res.since } : {}),
		...(res.truncated ? { truncated: true } : {}),
	};
}
