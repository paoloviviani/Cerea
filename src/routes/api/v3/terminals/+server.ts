import {
	closeTerminalEndpoint,
	listTerminalsEndpoint,
	openTerminalEndpoint,
	renameTerminalEndpoint,
} from "#lib/api/v3/terminals.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { pageById } from "#lib/server/api/v3/arrayPage.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { terminalItem } from "#lib/server/api/v3/serialize/terminal.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireTerminalAllowed } from "#lib/server/code/panel/gates.ts";
import { closeTerminal, openTerminal } from "#lib/server/code/panel/terminals.ts";

export const GET = agentRoute(
	listTerminalsEndpoint,
	async ({ event, device, deviceId, link, query }) => {
		const { workspaceId } = query;
		await requireTerminalAllowed(event, device, deviceId, { workspaceId });
		const { terminals } = await callOp(() => link.terminalList({ workspaceId }));
		// By id: the computer's order can change between two pages.
		return pageById(
			`terminals:${deviceId}:${workspaceId}`,
			terminals.map(terminalItem),
			(t) => t.id,
			query
		);
	}
);

export const POST = agentRoute(
	openTerminalEndpoint,
	async ({ event, device, deviceId, link, body }) => {
		const { workspaceId, cols, rows, cwd, name } = body;
		await requireTerminalAllowed(event, device, deviceId, { workspaceId });
		const terminal = await openTerminal(event, deviceId, link, {
			workspaceId,
			cols,
			rows,
			...(cwd !== undefined ? { cwd } : {}),
			...(name !== undefined ? { title: name } : {}),
		});
		return terminalItem(terminal);
	}
);

export const PATCH = agentRoute(
	renameTerminalEndpoint,
	async ({ event, device, deviceId, link, body }) => {
		const { terminalId, name } = body;
		await requireTerminalAllowed(event, device, deviceId, { terminalId });
		const { terminal } = await callOp(() => link.terminalRename({ terminalId, title: name }));
		return terminalItem(terminal);
	}
);

export const DELETE = agentRoute(
	closeTerminalEndpoint,
	async ({ event, device, deviceId, link, query }) => {
		const { terminalId, force } = query;
		await requireTerminalAllowed(event, device, deviceId, { terminalId });
		await closeTerminal(event, deviceId, link, terminalId, force);
		return undefined;
	}
);

export const fallback = apiMethodNotAllowed;
