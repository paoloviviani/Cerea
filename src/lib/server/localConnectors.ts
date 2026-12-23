import { error } from "@sveltejs/kit";
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { isMachineOnline } from "#lib/server/code/machines.ts";
import { localConnectorsEnabled } from "#lib/server/codeEnabled.ts";
import { localConnectorId } from "#lib/server/mcp/localUrl.ts";
import { serversOf, servesLocalConnectors } from "#lib/server/mcp/local.ts";
import { HEADLESS_MARKER } from "#lib/server/browser/availability.ts";
import { isBrowserServer, PLAYWRIGHT_BROWSER_SERVER } from "#lib/server/browser/contract.ts";
import { machineMode } from "#lib/types/machineProtocol.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import type { LocalMachineView, LocalServerView } from "#lib/types/LocalConnectors.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

/**
 * The Local connectors endpoints' shared gate: a signed-in person, and the deployment switch
 * (`LOCAL_CONNECTORS_ENABLED`). A 404 when off, so the tab reads as absent rather than refused.
 */
export function requireLocalConnectors(locals: App.Locals): { userId: ObjectId } {
	requireAuth(locals);
	if (!locals.user) error(401, "Login required");
	if (!localConnectorsEnabled()) error(404, "Local connectors are not turned on here.");
	return { userId: locals.user._id };
}

/**
 * This person's machines for the Local connectors tab: every connectors-mode machine that is
 * not revoked (a pending one is listed so it can be approved), and each paired agent machine
 * that has an `mcp.json`. Only the caller's own rows, ever.
 */
export async function localMachineViews(
	userId: ObjectId,
	{ codeAgents = false }: { codeAgents?: boolean } = {}
): Promise<LocalMachineView[]> {
	const devices = await collections.codeDevices
		.find({ userId: await ownerFilterValue(userId), status: { $ne: "revoked" } })
		.sort({ updatedAt: -1 })
		.toArray();
	const relevant = devices.filter(
		(device) =>
			machineMode(device.machine) === "connectors" ||
			(device.status === "paired" && servesLocalConnectors(device))
	);
	return Promise.all(relevant.map((device) => machineView(device, codeAgents)));
}

/** One computer as the Local connectors tab shows it. */
export async function machineView(
	device: CodeDevice,
	codeAgents: boolean,
	options: { stored?: boolean } = {}
): Promise<LocalMachineView> {
	const id = device._id.toString();
	const online = isMachineOnline(id);
	// A machine that is not approved yet is asked nothing: it may not offer anything yet.
	const { servers } =
		device.status === "paired"
			? await serversOf(device, options)
			: { servers: [] as never[] };
	const views: LocalServerView[] = servers
		.filter((server) => !isBrowserServer(server.name))
		.map((server) => ({
			id: localConnectorId(id, server.name),
			name: server.name,
			transport: server.transport,
			...(server.description ? { description: server.description } : {}),
			state: online ? server.state : "offline",
			...(server.detail ? { detail: server.detail } : {}),
			...(server.allowedTools ? { allowedTools: server.allowedTools } : {}),
		}));
	const runtime = servers.find((server) => isBrowserServer(server.name));
	// The retired runtime (`cerea-browser`) answers nothing the chat can use: the computer's galopin
	// replaces it at its next `browser setup` (the desktop app runs it at start).
	const retired = runtime?.name !== PLAYWRIGHT_BROWSER_SERVER;
	const browser = !runtime
		? undefined
		: !online
			? ("offline" as const)
			: runtime.state === "ready" && !retired
				? device.browserLease && device.browserLease.until.getTime() > Date.now()
					? ("busy" as const)
					: ("ready" as const)
				: ("problem" as const);
	return {
		id,
		name: device.name,
		status: device.status === "paired" ? "paired" : "pending",
		mode: machineMode(device.machine),
		...(device.cloudEnvironmentId ? { cloud: true as const } : {}),
		...(codeAgents && device.agentsOffAt && device.status === "paired"
			? { canUseForAgents: true as const }
			: {}),
		online,
		...(device.machine?.capabilities?.browserPipe ? { extension: true as const } : {}),
		createdAt: device.createdAt.toISOString(),
		...(device.lastSeenAt ? { lastSeenAt: device.lastSeenAt.toISOString() } : {}),
		...(device.pairedAt ? { pairedAt: device.pairedAt.toISOString() } : {}),
		...(device.mcpServersAt ? { serversAt: device.mcpServersAt.toISOString() } : {}),
		servers: views,
		...(browser ? { browser } : {}),
		...(browser && retired ? { browserRetired: true as const } : {}),
		...(browser && device.browserDefault ? { browserDefault: true } : {}),
		...(browser && runtime?.description?.includes(HEADLESS_MARKER)
			? { browserHeadless: true }
			: {}),
	};
}
