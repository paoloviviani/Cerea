/**
 * A computer of `GET /api/v3/computers?include=agents` as the panel's screens read it (the shape
 * they had from the old device list).
 */
import type { ComputerItem } from "#lib/api/v3/computers.ts";
import type { CodeDeviceView } from "#lib/server/codeDevices.ts";

type Detail = NonNullable<ComputerItem["agents"]["detail"]>;
export type AgentComputer = ComputerItem & { agents: { detail: Detail } };

export const runsAgents = (computer: ComputerItem): computer is AgentComputer =>
	computer.agents.detail !== undefined;

const appOf = (computer: ComputerItem) =>
	computer.runMode === "desktop_app" ? { desktopApp: true as const } : {};

export function deviceRow(computer: AgentComputer): CodeDeviceView {
	const { detail } = computer.agents;
	const web = detail.web;
	const run = computer.galopin?.upgrade.run;
	const reenroll = (computer.enrollAgain ?? undefined) as CodeDeviceView["reenroll"];
	return {
		id: computer.id,
		machineId: computer.machineId,
		name: computer.name,
		status: reenroll === "revoked" ? "revoked" : computer.pending ? "pending" : "paired",
		backends: detail.engines as unknown as CodeDeviceView["backends"],
		machine: { capabilities: detail.capabilities } as unknown as CodeDeviceView["machine"],
		...(computer.galopin?.version ? { agentVersion: computer.galopin.version } : {}),
		...(web?.agentContainer ? { agentContainer: true } : {}),
		...(web?.agentUpgrade ? { agentUpgrade: web.agentUpgrade } : {}),
		...appOf(computer),
		...(web?.agentRunMode ? { agentRunMode: web.agentRunMode } : {}),
		...(run
			? {
					upgrade: {
						state: run.state,
						targetVersion: run.targetVersion,
						startedAt: new Date(run.startedAt),
						...(web?.upgradedVersion ? { version: web.upgradedVersion } : {}),
					} as NonNullable<CodeDeviceView["upgrade"]>,
				}
			: {}),
		policy: {
			files: detail.policy.files,
			fileWrite: detail.policy.fileWrite,
			terminal: detail.policy.terminal,
			agentTools: detail.policy.agentTools,
			permission: { max: detail.policy.permissionCeiling },
			workspaceRoots: web?.workspaceRoots ?? [],
			...(web?.ownModelsPaired ? { ownModelsPaired: true } : {}),
		} as unknown as CodeDeviceView["policy"],
		credentialState: detail.credential as CodeDeviceView["credentialState"],
		online: computer.online,
		createdAt: new Date(computer.createdAt),
		...(computer.lastSeenAt ? { lastSeenAt: new Date(computer.lastSeenAt) } : {}),
		...(reenroll ? { reenroll } : {}),
		...(computer.agents.neverReview ? { neverReview: true } : {}),
		...(detail.cloudEnvironmentId ? { cloudEnvironmentId: detail.cloudEnvironmentId } : {}),
	};
}

/** A computer used only for connectors: it runs no coding agent, so it has no detail of one. */
export const forConnectorsOnly = (computer: ComputerItem) =>
	!computer.agents.used &&
	computer.connectors?.offered === true &&
	computer.kind !== "browser" &&
	!computer.pending &&
	computer.enrollAgain !== "revoked";

export function connectorsRow(computer: ComputerItem): CodeDeviceView {
	return {
		id: computer.id,
		machineId: computer.machineId,
		name: computer.name,
		status: "paired",
		...(computer.agents.switchable ? { agentsOff: true as const } : {}),
		backends: [],
		policy: undefined,
		credentialState: undefined,
		...appOf(computer),
		online: computer.online,
		createdAt: new Date(computer.createdAt),
		...(computer.lastSeenAt ? { lastSeenAt: new Date(computer.lastSeenAt) } : {}),
	} as unknown as CodeDeviceView;
}
