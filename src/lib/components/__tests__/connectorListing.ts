/** `GET /api/v3/connectors?include=detail`, answered from the shape the screens draw. */
import type { ListedConnectorItem } from "#lib/api/v3/connectors.ts";
import type { McpConnectorView } from "#lib/types/McpConnector.ts";

export const LIST_URL = "/api/v3/connectors?include=detail";

const TYPES = { none: "none", token: "key", oauth: "oauth", "user-key": "own_key" } as const;

export function listedConnector(view: McpConnectorView, position = 0): ListedConnectorItem {
	const item = {
		id: view.key,
		name: view.name,
		enabled: view.enabled,
		locked: view.mode === "locked",
		status: (view.nameClash
			? "name_clash"
			: view.connected
				? "ready"
				: view.auth === "none"
					? "unavailable"
					: "needs_sign_in") as ListedConnectorItem["status"],
		tools: (view.tools ?? []).map((tool) => ({
			name: tool.name,
			description: tool.description ?? null,
		})),
	};
	if (view.local) {
		return {
			...item,
			kind: "computer",
			computer: {
				id: view.local.deviceId,
				name: view.local.machineName,
				server: view.local.server,
				position,
				transport: view.local.transport,
				description: view.local.description ?? null,
				state: view.local.state,
				reason: view.local.detail ?? null,
				allowedTools: view.local.allowedTools ?? null,
			},
		};
	}
	return {
		...item,
		kind: view.scope === "deployment" ? "deployment" : "personal",
		detail: {
			description: view.description ?? null,
			url: view.url,
			manageable: view.manageable,
			appsAllowed: view.appsAllowed !== false,
			auth: {
				type: TYPES[view.auth],
				header: view.tokenHeader ?? null,
				clientId: view.clientId ?? null,
				ownClient: view.registrationSource === "static",
				clientSecretStored: false,
				issuer: view.issuer ?? null,
				scopes: view.scopes ?? [],
				scopesSupported: view.scopesSupported ?? [],
			},
			connected: view.connected,
			credentialStored: view.auth !== "none" && view.connected,
			canSignIn: view.canAuthorize,
			keyRefused: Boolean(view.keyRefused),
			keyHelpText: view.keyHelpText ?? null,
			keyHelpUrl: view.keyHelpUrl ?? null,
			lastError: view.lastError ?? null,
			checkedAt: view.checkedAt ?? null,
			updatedAt: view.updatedAt,
		},
	};
}

export const connectorListing = (views: McpConnectorView[]) =>
	Response.json({
		items: views.map((view, i) => listedConnector(view, i)),
		nextCursor: null,
	});
