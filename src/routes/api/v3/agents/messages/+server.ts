import { randomUUID } from "node:crypto";
import {
	sendAgentMessageEndpoint,
	withdrawAgentMessageEndpoint,
} from "#lib/api/v3/agentSessions.ts";
import { listAgentMessagesEndpoint } from "#lib/api/v3/agentTimeline.ts";
import {
	promptSession,
	runSessionCommand,
	withdrawPrompt,
} from "#lib/server/code/panel/sessions.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { surelyNotSent, takenFiles } from "#lib/server/api/v3/agentSessions.ts";
import { agentMessages } from "#lib/server/api/v3/agentTimeline.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(
	listAgentMessagesEndpoint,
	({ locals, device, deviceId, link, query: { agentId, before, limit } }) =>
		agentMessages({
			device,
			deviceId,
			link,
			agentId,
			before,
			limit,
			web: isWebSession(locals),
		})
);

export const POST = agentRoute(
	sendAgentMessageEndpoint,
	async ({ event, locals, device, deviceId, link, body }) => {
		const { agentId, text, command } = body;
		const uploads = body.uploads ?? [];
		if (command !== undefined && text !== undefined) {
			throw new ApiProblem("invalid_request", "Send either text or a command.", {
				fields: ["body.text", "body.command"],
			});
		}
		if (command === undefined && text === undefined && uploads.length === 0) {
			throw new ApiProblem("invalid_request", "Send text, uploads or a command.", {
				fields: ["body.text", "body.uploads", "body.command"],
			});
		}
		const messageId = body.messageId ?? randomUUID();
		const files = takenFiles(locals, device, link, agentId, messageId, uploads);
		const sending = {
			messageId,
			appSignInId: locals.appSignIn?.id,
			pasted: body.pasted,
			force: body.force,
			attachments: files.attachments,
		};
		try {
			if (command) {
				await runSessionCommand(event, link, deviceId, device, agentId, {
					...sending,
					...command,
				});
			} else {
				await promptSession(link, deviceId, device, agentId, {
					...sending,
					text: text ?? "",
				});
			}
		} catch (err) {
			await files.release({ refused: surelyNotSent(err) });
			throw err;
		}
		await files.confirm();
		return { messageId };
	}
);

export const DELETE = agentRoute(withdrawAgentMessageEndpoint, async (ctx) => {
	const { device, deviceId, link, query } = ctx;
	await withdrawPrompt(link, deviceId, device, query.agentId, query.messageId);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
