/**
 * A fork handoff (parity plan §4.2(a)), for the code panel's route and `/api/v3/agents/handoff`:
 * sync the source for its snapshot, curate it into a "chat history" attachment when carrying,
 * create the child on the chosen (default: source) device/workspace, and send the prompt with that
 * attachment. No lineage label exists on this wire: the child's header instead reads its own title
 * (`AgentView`'s "Handed off from ‹title›", a title-based link, per the spec's "keep it simple").
 */
import { randomUUID } from "node:crypto";
import { forgetEarlierSession } from "#lib/server/code/reusedSessionId.ts";
import { applyPermissionWord, holdPlan } from "#lib/server/code/agentSessions.ts";
import { buildHandoffHistory } from "#lib/server/code/handoff.ts";
import { MachineLink } from "#lib/server/code/machines.ts";
import {
	copySessionOrigins,
	recordPromptOrigin,
	recordSessionCreated,
} from "#lib/server/code/messageOrigins.ts";
import { unseenFiles } from "#lib/server/code/promptAttachments.ts";
import { getPairedDevice } from "#lib/server/codeDevices.ts";
import { HANDOFF_TITLE_PREFIX, type CodeDevice } from "#lib/types/CodeAgent.ts";
import type { Session } from "#lib/types/machineProtocol.ts";
import { callOp } from "./errors.ts";
import { panelRefusal } from "./refusal.ts";
import { discardSession, requireDrivable } from "./sessions.ts";
import { runningBackendId } from "#lib/utils/computerAgents.ts";

export interface HandoffInput {
	prompt: string;
	targetDevice?: string;
	workspaceId?: string;
	modeId?: string;
	modelId?: string;
	carry: boolean;
	uptoMessageId?: string;
	native?: boolean;
	/** Without `modeId`, start in the source's mode, not the computer's default. */
	keepMode?: boolean;
	/** Whether the composer saw pasted or quoted text in `prompt` (ADR 0156). */
	pasted?: boolean;
	/** The app sign-in that asked; absent for the web interface. */
	appSignInId?: string;
}

export async function handoffSession(
	locals: App.Locals,
	device: CodeDevice,
	link: MachineLink,
	sourceSessionId: string,
	body: HandoffInput
): Promise<{ session: Session; deviceId: string }> {
	const sourceDeviceId = device._id.toString();
	const targetDevice = body.targetDevice
		? await getPairedDevice(locals, body.targetDevice)
		: device;
	const targetDeviceId = targetDevice._id.toString();
	const targetLink = targetDeviceId === sourceDeviceId ? link : new MachineLink(targetDeviceId);
	const typed = {
		origin: "typed" as const,
		appSignInId: body.appSignInId,
		...(body.pasted === undefined ? {} : { pasted: body.pasted }),
	};

	const { session: sourceSession } = await callOp(() =>
		link.sessionGet({ sessionId: sourceSessionId })
	);
	// The child lands in the requested workspace, else the source session's: the model is checked
	// against that workspace's offer, as the panel's lists are.
	const childWorkspaceId = body.workspaceId ?? sourceSession.workspaceId;
	const modeId = body.modeId ?? (body.keepMode ? sourceSession.modeId : undefined);
	// A copy of a session held on Plan by its permissions (an engine without a plan agent) is held
	// too, when it keeps that session's mode.
	const sourceHeld =
		sourceSession.backend !== "opencode" &&
		sourceSession.permissionMode === "deny" &&
		(body.modeId === undefined ? body.keepMode === true : body.modeId === sourceSession.modeId);
	/** Before the first prompt: the copy reads only when it must. */
	const hold = (on: MachineLink, child: Session) =>
		callOp(async () => {
			if (!sourceHeld) return holdPlan(on, child, modeId ?? undefined);
			await applyPermissionWord(on, child, "deny");
			return { ...child, permissionMode: "deny" as const, autoClasses: undefined };
		});
	// The source's agent where the target computer runs it, else the target's default.
	const backend = runningBackendId(targetDevice, sourceSession.backend);
	if (body.modelId) {
		await requireDrivable(
			targetLink,
			targetDeviceId,
			targetDevice,
			body.modelId,
			childWorkspaceId,
			"The target computer",
			backend
		);
	}

	if (
		body.native &&
		targetLink === link &&
		(!body.workspaceId || body.workspaceId === sourceSession.workspaceId)
	) {
		// Only the fork itself may fall back (this machine cannot fork natively). Once a fork
		// exists, a later step that fails removes it again, so no second session is ever made by the
		// handoff below.
		let forked: { session: Session } | null = null;
		try {
			forked = await callOp(() =>
				link.sessionFork({
					sessionId: sourceSessionId,
					...(body.uptoMessageId ? { messageId: body.uptoMessageId } : {}),
					title: `${HANDOFF_TITLE_PREFIX}${sourceSession.title}`.slice(0, 120),
				})
			);
		} catch (err) {
			// Not any 404: a session that is gone must not be carried into a new one.
			if (panelRefusal(err)?.code !== "not_supported_by_computer") throw err;
		}
		if (forked) {
			let fork = forked.session;
			await forgetEarlierSession(targetDevice.userId, targetDeviceId, fork.id);
			try {
				let switched = fork;
				if (modeId && modeId !== fork.modeId) {
					const answer = await callOp(() => link.sessionSetMode({ sessionId: fork.id, modeId }));
					switched = answer.session;
				}
				if (body.modelId && body.modelId !== fork.modelId) {
					await callOp(() =>
						link.sessionSetModel({ sessionId: fork.id, modelId: body.modelId as string })
					);
				}
				fork = await hold(link, switched);
				// The fork starts with the source's messages and their ids: its inherited typed
				// messages keep their provenance (ADR 0156).
				await copySessionOrigins(device.userId, sourceDeviceId, sourceSessionId, fork.id);
				const forkMessageId = randomUUID();
				await recordPromptOrigin(
					{ userId: device.userId, deviceId: sourceDeviceId, sessionId: fork.id },
					forkMessageId,
					typed
				);
				await callOp(() =>
					link.sessionPrompt({
						sessionId: fork.id,
						text: body.prompt,
						clientMessageId: forkMessageId,
					})
				);
			} catch (err) {
				// The event feed was told of the fork when it was made.
				await discardSession(link, sourceDeviceId, fork.id);
				throw err;
			}
			return { session: fork, deviceId: targetDeviceId };
		}
	}

	let attachments: Array<{ type: "file"; mime: string; filename: string; url: string }> = [];
	if (body.carry) {
		const sync = await callOp(() => link.sessionSync({ sessionId: sourceSessionId }));
		if ("snapshot" in sync) {
			const { markdown } = buildHandoffHistory(sync.snapshot, body.uptoMessageId);
			if (markdown.trim()) {
				const base64 = Buffer.from(markdown, "utf8").toString("base64");
				attachments = [
					{
						type: "file",
						mime: "text/markdown",
						filename: "chat-history.md",
						url: `data:text/markdown;base64,${base64}`,
					},
				];
			}
		}
	}

	const { session } = await callOp(() =>
		targetLink.sessionCreate({
			workspaceId: body.workspaceId ?? sourceSession.workspaceId,
			...(backend ? { backend } : {}),
			title: `${HANDOFF_TITLE_PREFIX}${sourceSession.title}`.slice(0, 120),
			...(modeId ? { modeId } : {}),
			...(body.modelId ? { modelId: body.modelId } : {}),
		})
	);

	await forgetEarlierSession(targetDevice.userId, targetDeviceId, session.id);
	// A session of its own, created here. A native fork above gets no such mark: it starts with
	// words Cerea may never have seen.
	await recordSessionCreated({
		userId: targetDevice.userId,
		deviceId: targetDeviceId,
		sessionId: session.id,
	});

	let child: Session;
	try {
		child = await hold(targetLink, session);
	} catch (err) {
		await discardSession(targetLink, targetDeviceId, session.id);
		throw err;
	}

	const handoffMessageId = randomUUID();
	await recordPromptOrigin(
		{ userId: targetDevice.userId, deviceId: targetDeviceId, sessionId: session.id },
		handoffMessageId,
		{ ...typed, files: unseenFiles(attachments) }
	);
	await callOp(() =>
		targetLink.sessionPrompt({
			sessionId: session.id,
			text: body.prompt,
			clientMessageId: handoffMessageId,
			...(attachments.length ? { attachments } : {}),
		})
	);

	return { session: child, deviceId: targetDeviceId };
}
