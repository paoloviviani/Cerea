import { randomUUID } from "node:crypto";
import { error } from "@sveltejs/kit";
import { agentsCommand } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { markWithdrawn, recordPromptOrigin } from "#lib/server/code/messageOrigins.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { promptAttachments, unseenFiles } from "#lib/server/code/promptAttachments.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// A slash command run (PROTOCOL.md §6 session.command): accepted at once, the turn streams as
// events. The machine owns every gate (the shell veto, fileDeny, the model policy, the
// agent-escalation rule) and answers not_found / conflict / forbidden / invalid, which callOp maps
// onto their statuses. This side re-lists once so its own audit row can carry the command's origin
// and shell fact, and never its arguments; a name the machine no longer lists is refused here with
// the same not_found the machine would give.
export const POST = codeRoute(agentsCommand, async (ctx) => {
	const body = await ctx.body();
	const sessionId = ctx.params.id;
	const { deviceId, link } = ctx;
	const listed = await callOp(() => link.backendCommands({ sessionId }));
	const command = listed.commands.find((candidate) => candidate.name === body.name);
	if (!command) error(404, `No command named "${body.name}" on this machine.`);
	// Wire-null and field-absent both mean unknown: the machine never affirmed anything about this
	// command's shell.
	const shell = command.shell == null ? "unknown" : command.shell ? "true" : "false";
	const auditCommand = (outcome: string) =>
		recordCodeAudit(ctx.event, {
			action: "code.command",
			deviceId,
			name: command.name,
			origin: command.origin ?? "unknown",
			shell,
			outcome,
		});
	const attachments = body.messageId
		? await promptAttachments(
				codeAttachmentKey(ctx.device._id.toHexString(), sessionId),
				body.messageId
			)
		: [];
	// The user ran it: `/name arguments` is theirs, the expanded template is not. A distinct
	// origin: the reviewer counts it only on a message the machine marked as a command, and then
	// reads the marker's `/name arguments` (ADR 0156).
	const commandMessageId = body.messageId ?? randomUUID();
	await recordPromptOrigin({ userId: ctx.device.userId, deviceId, sessionId }, commandMessageId, {
		origin: "command",
		files: unseenFiles(attachments),
		pictures: attachments.length - unseenFiles(attachments),
		...(body.pasted === undefined ? {} : { pasted: body.pasted }),
	});
	try {
		await callOp(() =>
			link.sessionCommand({
				sessionId,
				name: body.name,
				arguments: body.arguments,
				clientMessageId: commandMessageId,
				...(body.templateHash ? { templateHash: body.templateHash } : {}),
				...(attachments.length ? { attachments } : {}),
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
			await markWithdrawn({ userId: ctx.device.userId, deviceId, sessionId }, commandMessageId);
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
	return { ok: true };
});

export const fallback = codeFallback;
