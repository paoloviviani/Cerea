import type { MachineLink } from "#lib/server/code/machines.ts";
import { filterModels } from "#lib/server/code/modelPolicy.ts";
import { ownModelsAllowed } from "#lib/server/code/ownModels.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { withWorkspaceFallback } from "./errors.ts";
import { refuse } from "./refusal.ts";

/** Longest provider id the models and modes routes will compare. */
const MAX_PROVIDER_ID = 200;

/** The provider a `v1/providers/<id>/(modes|models)` path names. The rest param arrives decoded, so
 * `%40`, `%2F` and `%3A` reach here as `@`, `/` and `:`. The id must be exactly one of this device's
 * registered backends; anything else is a 404 and never reaches the machine. */
export function providerEngine(
	device: { backends: Array<{ id: string }> },
	provider: string
): string {
	if (provider.length > MAX_PROVIDER_ID)
		refuse(404, "not_found", "This machine has no such engine.");
	if (!device.backends.some((backend) => backend.id === provider)) {
		refuse(404, "not_found", `This machine has no engine ${provider}.`);
	}
	return provider;
}

/** The engine's models the computer may drive; `hidden` counts the others, so that a picker can
 * say why its list is short. */
export async function engineModels(
	link: MachineLink,
	device: Pick<CodeDevice, "policy">,
	engine: string,
	workspace: string | undefined,
	refresh = false
) {
	const listed = await withWorkspaceFallback(workspace, (workspaceArgs) =>
		link.backendModels({ backend: engine, ...workspaceArgs, ...(refresh ? { refresh } : {}) })
	);
	const { models, hidden: hiddenHere } = filterModels(
		device,
		listed.models,
		await ownModelsAllowed()
	);
	// The agent filters by its own policy first and reports what it removed; whatever Cerea removes
	// on top is the defence-in-depth remainder.
	return { models, hidden: (listed.hidden ?? 0) + hiddenHere };
}

/** The engine's modes, exactly as the computer defines them. The folder, when known, matters:
 * ACP engines list a folder's models only once a session has opened there. */
export async function engineModes(
	link: MachineLink,
	engine: string,
	workspace: string | undefined
) {
	const { modes } = await withWorkspaceFallback(workspace, (workspaceArgs) =>
		link.backendModes({ backend: engine, ...workspaceArgs })
	);
	return modes;
}
