import { randomUUID } from "node:crypto";
import {
	sendAgentMessageEndpoint,
	withdrawAgentMessageEndpoint,
} from "#lib/api/v3/agentSessions.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { promptSession, runSessionCommand } from "#lib/server/code/panel/sessions.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { surelyNotSent, takenFiles } from "#lib/server/api/v3/agentSessions.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const POST = agentRoute(
	sendAgentMessageEndpoint,
	async ({ event, locals, device, deviceId, link, body }) => {
		const { agentId, text, command } = body;
		if ((text === undefined) === (command === undefined)) {
			throw new ApiProblem("invalid_request", "Send either text or a command.", {
				fields: ["body.text", "body.command"],
			});
		}
		const messageId = body.messageId ?? randomUUID();
		const files = takenFiles(locals, device, link, agentId, messageId, body.uploads ?? []);
		const sending = {
			messageId,
			appSignInId: locals.appSignIn?.id,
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
					text: text as string,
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

export const DELETE = agentRoute(withdrawAgentMessageEndpoint, async ({ link, query }) => {
	await callOp(() => link.sessionDequeue({ sessionId: query.agentId, id: query.messageId }));
	return undefined;
});

export const fallback = apiMethodNotAllowed;
