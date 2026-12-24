/** `/api/v3/computers`: the two web lists as one, and what they let the user do. */
import type { ComputerItem } from "#lib/api/v3/computers.ts";
import { ringComputers } from "#lib/server/bus/channels.ts";
import {
	anyRight,
	computerRights,
	inAgentsList,
	inConnectorsList,
	visibleComputer,
	visibleComputers,
	type ComputerRights,
} from "#lib/server/code/computers.ts";
import { setAgentUse, type AgentUseRefusal } from "#lib/server/code/agentUse.ts";
import {
	confirmPendingDevice,
	setDeviceNeverReview,
	startDeviceUpgrade,
	type UpgradeRefusal,
} from "#lib/server/code/deviceActions.ts";
import { removeOwnedDevice } from "#lib/server/code/removeDevice.ts";
import { isMachineOnline } from "#lib/server/code/machines.ts";
import { deviceView } from "#lib/server/codeDevices.ts";
import { localConnectorsAccessFor, localConnectorsEnabled } from "#lib/server/codeEnabled.ts";
import { machineView } from "#lib/server/localConnectors.ts";
import { galopinNeedsUpgrade, upgradeInstructions } from "#lib/galopinUpgrade.ts";
import { GALOPIN_LAST_CHANGED } from "#lib/utils/appVersion.ts";
import { machineMode } from "#lib/types/machineProtocol.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { pageOfArray } from "./arrayPage.ts";
import { ApiProblem, type ApiProblem as Problem } from "./problem.ts";
import { agentDetail } from "./serialize/computerAgent.ts";
import { isWebSession } from "./serialize/web.ts";
import type { ErrorCode } from "#lib/api/v3/problem.ts";

const none = () => new ApiProblem("not_found", "No such computer.");

export interface Caller {
	userId: NonNullable<App.Locals["user"]>["_id"];
	rights: ComputerRights;
	/** Whether taking agents away would leave the computer its connectors. */
	connectorsGranted: boolean;
}

/** Who asks and what they may do: refused when they have neither right, as before the body is read. */
export async function computersCaller(locals: App.Locals): Promise<Caller> {
	// Reached only where the instance has no sign-in: signed out is refused before this.
	if (!locals.user) throw new ApiProblem("forbidden", "Login required");
	const rights = await computerRights(locals);
	if (!anyRight(rights)) {
		throw new ApiProblem("not_found", "Computers are not available here.");
	}
	const connectorsGranted =
		localConnectorsEnabled() && (await localConnectorsAccessFor(locals)) === "ok";
	return { userId: locals.user._id, rights, connectorsGranted };
}

const isBrowser = (device: CodeDevice) => device.machine?.capabilities?.browserPipe === true;

type AgentsReason = NonNullable<ComputerItem["agents"]["reason"]>;

function agentsReason(device: CodeDevice, caller: Caller): AgentsReason | null {
	if (!caller.rights.agents) return "not_available";
	if (isBrowser(device)) return "browser";
	if (device.cloudEnvironmentId) return "cloud_environment";
	if (device.status === "revoked") return "enroll_again";
	if (device.status !== "paired") return "not_confirmed";
	if (device.agentsOffAt) return null;
	if (machineMode(device.machine) === "connectors") return "connectors_only";
	return caller.connectorsGranted ? null : "connectors_unavailable";
}

function galopinOf(device: CodeDevice, online: boolean): ComputerItem["galopin"] {
	const view = deviceView(device, online);
	const available = galopinNeedsUpgrade(device.agentVersion, GALOPIN_LAST_CHANGED);
	const run = view.upgrade;
	return {
		version: device.agentVersion ?? null,
		upgrade: {
			available,
			possible:
				available &&
				online &&
				device.status === "paired" &&
				device.agentUpgrade?.inPlace === true &&
				run?.state !== "running",
			how: available ? upgradeInstructions(view) : null,
			...(run
				? {
						run: {
							state: run.state,
							targetVersion: run.targetVersion,
							startedAt: new Date(run.startedAt).toISOString(),
						},
					}
				: {}),
		},
	};
}

async function item(
	device: CodeDevice,
	caller: Caller,
	detail: { web: boolean } | null = null
): Promise<ComputerItem> {
	const { rights } = caller;
	const id = device._id.toString();
	const online = isMachineOnline(id);
	const agentsView = rights.agents && inAgentsList(device);
	// A session screen reads this often, and its connectors are not what it is there for: no
	// computer is kept waiting for them.
	const local =
		rights.connectors && inConnectorsList(device)
			? await machineView(device, rights.agents, { stored: detail !== null })
			: null;
	const reason = agentsReason(device, caller);
	const reenroll = deviceView(device, online).reenroll;
	return {
		id,
		name: device.name,
		machineId: device.machineId,
		kind: device.cloudEnvironmentId
			? "cloud_environment"
			: isBrowser(device)
				? "browser"
				: "computer",
		system: device.agentOs ?? null,
		pending: device.status === "pending",
		enrollAgain: reenroll ?? null,
		removable: !device.cloudEnvironmentId,
		online,
		lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
		createdAt: device.createdAt.toISOString(),
		updatedAt: device.updatedAt.toISOString(),
		...(agentsView && !isBrowser(device) ? { galopin: galopinOf(device, online) } : {}),
		agents: {
			used: machineMode(device.machine) !== "connectors",
			switchable: reason === null,
			reason,
			neverReview: rights.agents && device.neverReview === true,
			...(detail && agentsView && !isBrowser(device)
				? { detail: agentDetail(device, detail) }
				: {}),
		},
		connectors: {
			servers: (local?.servers ?? []).map((server) => ({
				id: server.id,
				name: server.name,
				transport: server.transport,
				state: server.state,
				description: server.description ?? null,
				detail: server.detail ?? null,
				allowedTools: server.allowedTools ?? null,
			})),
			browser: local?.browser ?? null,
			browserDefault: local?.browserDefault === true,
			offered: local !== null,
			browserReason: local?.browserRetired ? "outdated" : null,
		},
	};
}

export async function apiComputers(
	locals: App.Locals,
	page: { cursor?: string; limit: number; include?: "agents" }
): Promise<{ items: ComputerItem[]; nextCursor: string | null }> {
	const caller = await computersCaller(locals);
	const rows = (await visibleComputers(caller.userId, caller.rights)).sort(
		(a, b) => a.name.localeCompare(b.name) || a._id.toString().localeCompare(b._id.toString())
	);
	// Only the page's computers are asked for their servers.
	const { items, nextCursor } = pageOfArray("computers", rows, (d) => d._id.toString(), page);
	const detail = page.include === "agents" ? { web: isWebSession(locals) } : null;
	return {
		items: await Promise.all(items.map((device) => item(device, caller, detail))),
		nextCursor,
	};
}

async function owned(caller: Caller, id: string): Promise<CodeDevice> {
	const device = await visibleComputer(caller.userId, caller.rights, id);
	if (!device) throw none();
	return device;
}

const reread = async (caller: Caller, id: string) => item(await owned(caller, id), caller);

const problem = (code: ErrorCode, detail: string): Problem => new ApiProblem(code, detail);

const AGENT_USE_PROBLEMS: Record<AgentUseRefusal, () => Problem> = {
	not_found: none,
	not_paired: () => problem("computer_not_confirmed", "That computer is not confirmed yet."),
	cloud_environment: () =>
		problem("conflict", "This is a cloud environment. It only runs coding agents."),
	browser: () =>
		problem("computer_not_for_agents", "That is a browser; it does not run coding agents."),
	connectors_only: () =>
		problem("computer_not_for_agents", "That computer only offers connectors, not coding agents."),
	local_connectors_unavailable: () =>
		problem(
			"connectors_unavailable",
			"Connectors are not available to you here, so there would be nothing left to use this computer for. Remove it instead."
		),
	not_switched_off: () =>
		problem("computer_not_for_agents", "Coding agents were not switched off for that computer."),
};

const NO_AGENTS = "Coding agents are not available for your account.";

export async function updateComputer(
	locals: App.Locals,
	body: { id: string; agents?: boolean; neverReview?: boolean }
): Promise<ComputerItem> {
	const caller = await computersCaller(locals);
	const device = await owned(caller, body.id);
	const { agents, neverReview } = body;
	if (agents === undefined && neverReview === undefined) return item(device, caller);
	// Both rows of the web's Agents panel: refused as a whole before anything changes.
	if (!caller.rights.agents) throw problem("forbidden", NO_AGENTS);
	if (device.status === "revoked") {
		throw problem("conflict", "That computer must be enrolled again first.");
	}
	const used = machineMode(device.machine) !== "connectors";
	// Asking for what already holds is done already.
	const switching = agents !== undefined && agents !== used;
	if (neverReview !== undefined && !used && !device.agentsOffAt) {
		throw AGENT_USE_PROBLEMS.connectors_only();
	}
	if (switching) {
		const result = await setAgentUse(caller.userId, body.id, agents, locals);
		if (!result.ok) throw AGENT_USE_PROBLEMS[result.reason]();
		ringComputers(caller.userId);
	}
	if (neverReview !== undefined) {
		if (!(await setDeviceNeverReview(caller.userId, device._id, neverReview))) throw none();
	}
	// Switched off, it may have left every list the user reads.
	return reread(caller, body.id);
}

export async function removeComputer(locals: App.Locals, id: string): Promise<void> {
	const caller = await computersCaller(locals);
	await owned(caller, id);
	const removed = await removeOwnedDevice(caller.userId, id, { refuseCloud: true });
	if (!removed.ok) {
		if (removed.reason === "cloud_environment") {
			throw problem(
				"conflict",
				"This is a cloud environment. Delete it in the web interface, with its container."
			);
		}
		throw none();
	}
	ringComputers(caller.userId);
}

export async function confirmComputer(locals: App.Locals, id: string): Promise<ComputerItem> {
	const caller = await computersCaller(locals);
	const device = await owned(caller, id);
	// The click is the user's proof, and an app cannot show that there was one. The write is pinned
	// to the mode read here, so a computer that turns to coding agents meanwhile is not confirmed.
	if (
		locals.appSignIn &&
		device.status === "pending" &&
		machineMode(device.machine) !== "connectors"
	) {
		throw problem(
			"confirm_in_browser",
			"A computer with coding agents is confirmed in the web interface. Open Cerea in the browser."
		);
	}
	if (!(await confirmPendingDevice(device))) {
		throw problem("computer_not_pending", "That computer is not waiting for confirmation.");
	}
	return reread(caller, id);
}

const UPGRADE_CODES: Record<UpgradeRefusal, ErrorCode> = {
	not_paired: "computer_not_confirmed",
	offline: "computer_offline",
	not_in_place: "upgrade_unavailable",
	current: "computer_up_to_date",
	running: "upgrade_running",
	refused: "upgrade_unavailable",
	unavailable: "unavailable",
	failed: "upstream_error",
};

export async function upgradeComputer(locals: App.Locals, id: string) {
	const caller = await computersCaller(locals);
	const device = await owned(caller, id);
	// The button is the Agents panel's.
	if (!caller.rights.agents || !inAgentsList(device)) {
		throw problem("upgrade_unavailable", "This computer cannot be upgraded from here.");
	}
	if (device.status === "revoked") {
		throw problem("upgrade_unavailable", "That computer must be enrolled again first.");
	}
	const result = await startDeviceUpgrade(device, caller.userId);
	if (!result.ok) throw problem(UPGRADE_CODES[result.reason], result.message);
	const { state, targetVersion, startedAt } = result.upgrade;
	return {
		upgrade: { state, targetVersion, startedAt: startedAt.toISOString() },
		unconfirmed: result.unconfirmed === true,
	};
}
