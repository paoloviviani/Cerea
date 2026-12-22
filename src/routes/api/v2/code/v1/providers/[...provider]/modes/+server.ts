import { providersModes } from "#lib/codeContract.ts";
import { withWorkspaceFallback } from "#lib/server/code/panel/errors.ts";
import { providerEngine } from "#lib/server/code/panel/providers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import type { CodeProviderMode } from "#lib/types/CodeAgent.ts";

// A provider is an engine the machine registered: `opencode`, or an ACP engine such as
// `acp:@mistralai/mistral-vibe`, which holds `@` and `/`. So this route takes everything up to the
// last segment; `providerEngine` then accepts only this device's own backend ids. The backend's
// modes, exactly as the machine defines them, for the composer's pills.
export const GET = codeRoute(providersModes, async (ctx) => {
	const provider = providerEngine(ctx.device, ctx.params.provider);
	// The folder the composer is in, when it knows one: ACP engines list a folder's models only once
	// a session has opened there. Absent, the call is unchanged.
	const { workspace } = ctx.query(["workspace"]);
	const { modes } = await withWorkspaceFallback(workspace, (workspaceArgs) =>
		ctx.link.backendModes({ backend: provider, ...workspaceArgs })
	);
	const mapped: CodeProviderMode[] = modes.map((mode) => ({
		id: mode.id,
		label: mode.label,
		...(mode.description ? { description: mode.description } : {}),
	}));
	return { modes: mapped };
});

export const fallback = codeFallback;
