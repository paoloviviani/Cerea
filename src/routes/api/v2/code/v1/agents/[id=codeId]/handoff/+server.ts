import { randomUUID } from "node:crypto";
import { error } from "@sveltejs/kit";
import { agentsHandoff } from "#lib/codeContract.ts";
import { modelDrivable, modelRefusalMessage } from "#lib/server/code/agentSessions.ts";
import { buildHandoffHistory } from "#lib/server/code/handoff.ts";
import { MachineLink } from "#lib/server/code/machines.ts";
import {
	copySessionOrigins,
	recordPromptOrigin,
	recordSessionCreated,
} from "#lib/server/code/messageOrigins.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { unseenFiles } from "#lib/server/code/promptAttachments.ts";
import { toSession } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { getPairedDevice } from "#lib/server/codeDevices.ts";
import { HANDOFF_TITLE_PREFIX } from "#lib/types/CodeAgent.ts";
import type { Session } from "#lib/types/machineProtocol.ts";

// A fork handoff (parity plan §4.2(a)): sync the source for its snapshot, curate it into a "chat
// history" attachment when carrying, create the child on the chosen (default: source)
// device/workspace, and send the prompt with that attachment. No lineage label exists on this wire:
// the child's header instead reads its own title (`AgentView`'s "Handed off from ‹title›", a
// title-based link, per the spec's "keep it simple").
export const POST = codeRoute(agentsHandoff, async (ctx) => {
	const body = await ctx.body();
	const { device, link, event } = ctx;
	const sourceSessionId = ctx.params.id;
	const targetDevice = body.targetDevice
		? await getPairedDevice(event.locals, body.targetDevice)
		: device;
	const targetLink =
		targetDevice._id.toString() === device._id.toString()
			? link
			: new MachineLink(targetDevice._id.toString());

	const { session: sourceSession } = await callOp(() =>
		link.sessionGet({ sessionId: sourceSessionId })
	);
	// The child lands in the requested workspace, else the source session's: the model is checked
	// against that workspace's offer, as the panel's lists are.
	const childWorkspaceId = body.workspaceId ?? sourceSession.workspaceId;
	if (body.modelId) {
		const check = await modelDrivable(targetLink, targetDevice, body.modelId, childWorkspaceId);
		if (!check.ok) error(403, modelRefusalMessage(check.reason, "The target computer"));
	}

	if (
		body.native &&
		targetLink === link &&
		(!body.workspaceId || body.workspaceId === sourceSession.workspaceId)
	) {
		// Only the fork itself may fall back (404: this machine cannot fork natively). Once a fork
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
			const status = (err as { status?: unknown } | null)?.status;
			if (status !== 404) throw err;
		}
		if (forked) {
			const fork = forked.session;
			try {
				if (body.modeId && body.modeId !== fork.modeId) {
					await callOp(() =>
						link.sessionSetMode({ sessionId: fork.id, modeId: body.modeId as string })
					);
				}
				if (body.modelId && body.modelId !== fork.modelId) {
					await callOp(() =>
						link.sessionSetModel({ sessionId: fork.id, modelId: body.modelId as string })
					);
				}
				// The fork starts with the source's messages and their ids: its inherited typed
				// messages keep their provenance (ADR 0156).
				await copySessionOrigins(device.userId, ctx.deviceId, sourceSessionId, fork.id);
				const forkMessageId = randomUUID();
				await recordPromptOrigin(
					{ userId: device.userId, deviceId: ctx.deviceId, sessionId: fork.id },
					forkMessageId,
					{ origin: "typed", ...(body.pasted === undefined ? {} : { pasted: body.pasted }) }
				);
				await callOp(() =>
					link.sessionPrompt({
						sessionId: fork.id,
						text: body.prompt,
						clientMessageId: forkMessageId,
					})
				);
			} catch (err) {
				await link.sessionArchive({ sessionId: fork.id }).catch(() => undefined);
				throw err;
			}
			return { agent: toSession(fork), deviceId: targetDevice._id.toString() };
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
			backend: sourceSession.backend,
			title: `${HANDOFF_TITLE_PREFIX}${sourceSession.title}`.slice(0, 120),
			...(body.modeId ? { modeId: body.modeId } : {}),
			...(body.modelId ? { modelId: body.modelId } : {}),
		})
	);

	// A session of its own, created here. A native fork above gets no such mark: it starts with
	// words Cerea may never have seen.
	await recordSessionCreated({
		userId: targetDevice.userId,
		deviceId: targetDevice._id.toString(),
		sessionId: session.id,
	});

	const handoffMessageId = randomUUID();
	await recordPromptOrigin(
		{ userId: targetDevice.userId, deviceId: targetDevice._id.toString(), sessionId: session.id },
		handoffMessageId,
		{
			origin: "typed",
			files: unseenFiles(attachments),
			...(body.pasted === undefined ? {} : { pasted: body.pasted }),
		}
	);
	await callOp(() =>
		targetLink.sessionPrompt({
			sessionId: session.id,
			text: body.prompt,
			clientMessageId: handoffMessageId,
			...(attachments.length ? { attachments } : {}),
		})
	);

	return { agent: toSession(session), deviceId: targetDevice._id.toString() };
});

export const fallback = codeFallback;
