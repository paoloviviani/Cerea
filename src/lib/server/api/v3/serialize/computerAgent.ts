/**
 * The machine's account of itself, as `GET /computers?include=agents` answers it: the fields the
 * web's session screens read from `/api/v2/code/devices`, and no others.
 */
import type { ComputerItem } from "#lib/api/v3/computers.ts";
import { displayRunMode } from "#lib/galopinRunMode.ts";
import type { Backend, Machine, Policy } from "#lib/types/machineProtocol.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { ceilingOfPolicy } from "#lib/utils/permissionRules.ts";

type Detail = NonNullable<ComputerItem["agents"]["detail"]>;

/*
 * Every wire field is sent or named here as left out, so that a new one fails `npm run check`.
 * Left out: what no screen reads (the server's own business, or the machine's).
 */
type AssertNever<T extends never> = T;
export type EngineCapabilitiesAreMapped = AssertNever<
	Exclude<
		keyof Backend["capabilities"],
		| keyof Detail["engines"][number]["capabilities"]
		| "diff"
		| "children"
		| "worktrees"
		| "questions"
		| "toolImages"
		| "agentTools"
		| "coordinationGrant"
		| "scheduleTools"
		| "scheduleAgain"
		| "gatewayTools"
		| "historyPaging"
	>
>;
export type MachineCapabilitiesAreMapped = AssertNever<
	Exclude<
		keyof Machine["capabilities"],
		| keyof Detail["capabilities"]
		| "mcp"
		| "browserStage"
		| "browserPipe"
		| "fileTransfer"
		| "sharedFileSave"
		| "relayedCoordination"
		| "relayedByRule"
		| "secretRules"
		| "outsideByRule"
		| "runTools"
		| "agentSetup"
		| "openElsewhere"
	>
>;
// Folder paths and secret-file patterns among them: the owner's, set and read on the computer.
export type PolicyIsMapped = AssertNever<
	Exclude<
		keyof Policy,
		| keyof Detail["policy"]
		| "permission"
		| "autoAccept"
		| "workspaceRoots"
		| "allowFreeModels"
		| "fileDeny"
		| "maxTerminals"
		| "relayedCoordination"
		| "backgroundSubagents"
		| "ownModelsPaired"
	>
>;

/** `hello` reports the default agent first. */
function engine(backend: Backend, index: number): Detail["engines"][number] {
	const { id, version, capabilities: c } = backend;
	return {
		id,
		version,
		...(backend.engine ? { engine: backend.engine } : {}),
		default: index === 0,
		capabilities: {
			files: c.files,
			images: c.images,
			usage: c.usage,
			compact: c.compact,
			revert: c.revert === true,
			revertFiles: c.revertFiles === true,
			revertPreview: c.revertPreview === true,
			// An older machine leaves it out, and had it with `revert`.
			unrevert: c.unrevert ?? c.revert === true,
			fork: c.fork === true,
			efforts: c.efforts === true,
			plan: c.plan !== false,
			steer: c.steer === true,
			queue: c.queue === true,
			showUser: c.showUser === true,
		},
	};
}

/** What the web's pages show and an app has no use for, the folders of the computer among it. */
function webDetail(device: CodeDevice): NonNullable<Detail["web"]> {
	const upgraded = device.upgradeRun?.version;
	return {
		workspaceRoots: device.policy?.workspaceRoots ?? [],
		...(device.agentContainer ? { agentContainer: true } : {}),
		...(device.agentUpgrade ? { agentUpgrade: device.agentUpgrade } : {}),
		...(device.agentRunMode ? { agentRunMode: device.agentRunMode } : {}),
		...(upgraded ? { upgradedVersion: upgraded } : {}),
		// An older galopin says it as `allowFreeModels`.
		...(device.policy?.ownModelsPaired || device.policy?.allowFreeModels
			? { ownModelsPaired: true }
			: {}),
	};
}

export function agentDetail(device: CodeDevice, { web = false } = {}): Detail {
	const c = device.machine?.capabilities ?? {};
	const policy = device.policy;
	const runMode = displayRunMode(device);
	return {
		machineId: device.machineId,
		engines: device.backends.map(engine),
		capabilities: {
			files: c.files === true,
			fileSearch: c.fileSearch === true,
			fileWatch: c.fileWatch === true,
			fileWrite: c.fileWrite === true,
			fileUpload: c.fileUpload === true,
			fileDownload: c.fileDownload === true,
			folderDownload: c.folderDownload === true,
			fileDelete: c.fileDelete === true,
			git: c.git === true,
			terminal: c.terminal === true,
			sessionChanges: c.sessionChanges === true,
			delegateProfiles: c.delegateProfiles === true,
			agents: c.agents === true,
		},
		policy: {
			files: policy?.files ?? "read",
			fileWrite: policy?.fileWrite ?? "denied",
			terminal: policy?.terminal ?? "denied",
			agentTools: policy?.agentTools ?? "allowed",
			permissionCeiling: ceilingOfPolicy(policy),
		},
		// A row without a state, written by hand or by an old version, must not fail the whole list.
		credential: device.credentialState ?? "ok",
		...(runMode ? { runMode } : {}),
		...(device.cloudEnvironmentId
			? { cloudEnvironmentId: device.cloudEnvironmentId.toString() }
			: {}),
		...(web ? { web: webDetail(device) } : {}),
	};
}
