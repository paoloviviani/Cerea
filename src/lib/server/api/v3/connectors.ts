/**
 * The connectors of `/api/v3`: what Resources lists, without any address, header or credential.
 * The `.env` servers, the administrator's and the user's own connectors, and the servers on the
 * user's computers.
 */
import type { ConnectorItem } from "#lib/api/v3/connectors.ts";
import { knownTools } from "#lib/server/mcp/catalogCache.ts";
import { viewsFor } from "#lib/server/mcp/connectors.ts";
import {
	baseKey,
	isEnabled,
	loadPolicies,
	loadSwitches,
	policyIn,
} from "#lib/server/mcp/deploymentModes.ts";
import { localConnectorViews } from "#lib/server/mcp/local.ts";
import { getMcpServers } from "#lib/server/mcp/registry.ts";
import type { McpConnectorView } from "#lib/types/McpConnector.ts";

const toolsOf = (tools: { name: string; description?: string }[] = []) =>
	tools.map((tool) => ({ name: tool.name, description: tool.description ?? null }));

function statusOf(view: McpConnectorView): ConnectorItem["status"] {
	if (view.nameClash) return "name_clash";
	if (view.connected) return "ready";
	const signIn = view.local
		? view.local.state === "needs-login"
		: view.auth === "oauth" || view.auth === "user-key";
	return signIn ? "needs_sign_in" : "unavailable";
}

async function envConnectors(locals: App.Locals): Promise<ConnectorItem[]> {
	const [policies, switches] = await Promise.all([loadPolicies(), loadSwitches(locals.user?._id)]);
	return getMcpServers().flatMap((server): ConnectorItem[] => {
		const id = baseKey(server.name);
		const policy = policyIn(policies, id);
		if (policy.mode === "off") return [];
		return [
			{
				id,
				name: server.name,
				kind: "deployment",
				enabled: isEnabled(id, policy, switches),
				locked: policy.mode === "locked",
				status: "ready",
				tools: toolsOf(knownTools(server.url)),
			},
		];
	});
}

export async function apiConnectors(locals: App.Locals): Promise<ConnectorItem[]> {
	const userId = locals.user?._id;
	// Never as an administrator: nothing here is changed or seen as one.
	const [env, configured, local] = await Promise.all([
		envConnectors(locals),
		userId ? viewsFor(userId) : [],
		userId ? localConnectorViews(userId) : [],
	]);
	const rows = [...configured, ...local].map((view): ConnectorItem => ({
		id: view.key,
		name: view.name,
		kind: view.local ? "computer" : view.scope === "deployment" ? "deployment" : "personal",
		enabled: view.enabled,
		locked: view.mode === "locked",
		status: statusOf(view),
		tools: toolsOf(view.tools),
	}));
	return [...env, ...rows].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
