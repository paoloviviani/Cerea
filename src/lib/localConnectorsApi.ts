/**
 * The browser's calls for the Local connectors tab and a local connector's sign-in (ADR 0102),
 * over `/api/v3` (`/computers` and a computer's `/connectors`), answered in the shape the tab draws.
 */
import type { ComputerItem } from "#lib/api/v3/computers.ts";
import type { ConnectorDetailItem } from "#lib/api/v3/connectors.ts";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
import type {
	LocalMachineView,
	LocalServerView,
	LocalToolsAnswer,
} from "#lib/types/LocalConnectors.ts";

export class LocalConnectorsApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		/** `reauth_required` when the sign-in is too old to approve a machine. */
		readonly code?: string
	) {
		super(message);
		this.name = "LocalConnectorsApiError";
	}
}

/** What this screen says where the API's own sentence is worded for another reader. */
type Sentences = Partial<Record<ErrorCode, string>>;

async function call<T>(run: () => Promise<T>, sentences: Sentences = {}): Promise<T> {
	try {
		return await run();
	} catch (err) {
		if (!(err instanceof ApiV3Error)) throw err;
		const message =
			(err.code && sentences[err.code]) ??
			errorSentence(err, "", (status) => `The request failed (${status}).`);
		throw new LocalConnectorsApiError(message, err.status, err.code);
	}
}

const NO_COMPUTER = "No such computer.";

/** The tab's card, from the computer as the API lists it. */
function toMachine(computer: ComputerItem): LocalMachineView {
	const { agents, connectors } = computer;
	const paired = !computer.pending;
	return {
		id: computer.id,
		name: computer.name,
		status: paired ? "paired" : "pending",
		mode: agents.used ? "agent" : "connectors",
		...(computer.kind === "cloud_environment" ? { cloud: true as const } : {}),
		...(!agents.used && agents.switchable ? { canUseForAgents: true as const } : {}),
		online: computer.online,
		...(computer.kind === "browser" ? { extension: true as const } : {}),
		createdAt: computer.createdAt,
		...(computer.lastSeenAt ? { lastSeenAt: computer.lastSeenAt } : {}),
		servers: connectors.servers.map((server) => ({
			id: server.id,
			name: server.name,
			transport: server.transport as LocalServerView["transport"],
			...(server.description ? { description: server.description } : {}),
			state: server.state as LocalServerView["state"],
			...(server.detail ? { detail: server.detail } : {}),
			...(server.allowedTools ? { allowedTools: server.allowedTools } : {}),
		})),
		...(connectors.browser
			? { browser: connectors.browser as NonNullable<LocalMachineView["browser"]> }
			: {}),
		...(connectors.browserReason === "outdated" ? { browserRetired: true as const } : {}),
		...(connectors.browserDefault ? { browserDefault: true } : {}),
	};
}

/** The computers that offer connectors, the last changed first. */
export async function listLocalMachines(): Promise<LocalMachineView[]> {
	const items: ComputerItem[] = [];
	let cursor: string | null = null;
	do {
		const page: { items: ComputerItem[]; nextCursor: string | null } = await call(
			() =>
				apiV3(`/computers?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, {
					signal: AbortSignal.timeout(20_000),
				}),
			{ not_found: "Local connectors are not turned on here." }
		);
		items.push(...page.items);
		cursor = page.nextCursor;
	} while (cursor);
	return items
		.filter((computer) => computer.connectors.offered)
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
		.map(toMachine);
}

/**
 * The tool names of one of the person's own local servers, by connector id
 * (`local:<device>:<server>`). Resolves with `{ error }` when the server cannot be listed now.
 */
export async function listLocalServerTools(connectorId: string): Promise<LocalToolsAnswer> {
	const detail = await call(
		() =>
			apiV3<ConnectorDetailItem>(`/connectors/detail?id=${encodeURIComponent(connectorId)}`, {
				signal: AbortSignal.timeout(40_000),
			}),
		{ not_found: "No such local connector." }
	);
	if (detail.lastError) return { error: detail.lastError };
	return {
		tools: detail.tools.map(({ name, description }) => ({
			name,
			...(description ? { description } : {}),
		})),
	};
}

/** Approve a machine that connected and is waiting: the fresh human confirmation. */
export async function confirmLocalMachine(id: string): Promise<void> {
	await call(() => apiV3("/computers/confirm", { method: "POST", body: { id } }), {
		not_found: NO_COMPUTER,
		computer_not_pending: "That computer is not waiting for approval.",
		reauth_required: "Your sign-in is older than 7 days. Sign in again.",
	});
}

/** Revoke a paired machine, or reject one still waiting: the same tombstoning action. */
export async function revokeLocalMachine(id: string): Promise<void> {
	await call(() => apiV3(`/computers?id=${encodeURIComponent(id)}`, { method: "DELETE" }), {
		not_found: NO_COMPUTER,
		conflict: "This is a cloud environment. Delete it under Computers in the sidebar.",
	});
}

/** Start a local http connector's sign-in; resolves with the address to send the browser to. */
export async function startLocalSignIn(connectorId: string, next: string): Promise<string> {
	const { authorizeUrl } = await call(() =>
		apiV3<{ authorizeUrl: string }>("/connectors/sign-in", {
			method: "POST",
			body: { id: connectorId, next },
		})
	);
	return authorizeUrl;
}
