/**
 * The connector screens' calls to `/api/v3/connectors`, and its answers in the shape the screens
 * draw (`McpConnectorView`).
 */
import type {
	createConnectorEndpoint,
	ListedConnectorItem,
	updateConnectorEndpoint,
} from "#lib/api/v3/connectors.ts";
import { CONTRACT_MISMATCH } from "#lib/api/v3/problem.ts";
import { m } from "#lib/paraglide/messages.js";
import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
import type { McpConnectorView } from "#lib/types/McpConnector.ts";
import type { z } from "zod";

type CreateBody = z.input<typeof createConnectorEndpoint.body>;
export type ConnectorUpdate = z.input<typeof updateConnectorEndpoint.body>;

const AUTH = { none: "none", key: "token", oauth: "oauth", own_key: "user-key" } as const;

function toView(item: ListedConnectorItem): McpConnectorView {
	const { detail, computer } = item;
	const deployment = item.kind === "deployment";
	// An empty list means "none" only after a check that worked, or where a computer allows none.
	const known = detail ? detail.checkedAt && !detail.lastError : computer?.allowedTools;
	const tools =
		item.tools.length || known
			? item.tools.map(({ name, description }) => ({
					name,
					...(description ? { description } : {}),
				}))
			: undefined;
	const shared = {
		id: item.id.replace(/^connector:/, ""),
		key: item.id,
		name: item.name,
		scope: deployment ? ("deployment" as const) : ("user" as const),
		enabled: item.enabled,
		...(deployment ? { mode: item.locked ? ("locked" as const) : ("on" as const) } : {}),
		...(item.status === "name_clash" ? { nameClash: true } : {}),
		...(tools ? { tools } : {}),
	};
	if (computer) {
		const needsSignIn = computer.state === "needs-login";
		return {
			...shared,
			url: "",
			auth: needsSignIn ? "oauth" : "none",
			manageable: false,
			connected: computer.state === "ready",
			canAuthorize: needsSignIn && computer.transport === "http",
			updatedAt: "",
			local: {
				deviceId: computer.id,
				machineName: computer.name,
				server: computer.server,
				transport: computer.transport as "stdio" | "http" | "sse",
				state: computer.state as NonNullable<McpConnectorView["local"]>["state"],
				...(computer.description ? { description: computer.description } : {}),
				...(computer.reason ? { detail: computer.reason } : {}),
				...(computer.allowedTools ? { allowedTools: computer.allowedTools } : {}),
			},
		};
	}
	const auth = detail?.auth;
	return {
		...shared,
		url: detail?.url ?? "",
		auth: AUTH[auth?.type as keyof typeof AUTH] ?? "none",
		manageable: detail?.manageable ?? false,
		appsAllowed: detail?.appsAllowed ?? true,
		connected: detail?.connected ?? false,
		canAuthorize: detail?.canSignIn ?? false,
		updatedAt: detail?.updatedAt ?? "",
		...(detail?.description ? { description: detail.description } : {}),
		...(auth?.header ? { tokenHeader: auth.header } : {}),
		...(auth?.clientId
			? { clientId: auth.clientId, registrationSource: auth.ownClient ? "static" : "dcr" }
			: {}),
		...(auth?.issuer ? { issuer: auth.issuer } : {}),
		...(auth?.scopes.length ? { scopes: auth.scopes } : {}),
		...(auth ? { scopesSupported: auth.scopesSupported } : {}),
		...(detail?.keyRefused ? { keyRefused: true } : {}),
		...(detail?.keyHelpText ? { keyHelpText: detail.keyHelpText } : {}),
		...(detail?.keyHelpUrl ? { keyHelpUrl: detail.keyHelpUrl } : {}),
		...(detail?.lastError ? { lastError: detail.lastError } : {}),
		...(detail?.checkedAt ? { checkedAt: detail.checkedAt } : {}),
	};
}

/** The last changed first, then each computer's in the order it lists them. */
function inScreenOrder(a: ListedConnectorItem, b: ListedConnectorItem): number {
	if (a.computer && b.computer) {
		return a.computer.id.localeCompare(b.computer.id) || a.computer.position - b.computer.position;
	}
	if (a.computer || b.computer) return a.computer ? 1 : -1;
	return (b.detail?.updatedAt ?? "").localeCompare(a.detail?.updatedAt ?? "");
}

/** Every page. The `.env` servers are left out: they have a list of their own (`mcpServers.ts`). */
export async function listConnectors(): Promise<McpConnectorView[]> {
	const items: ListedConnectorItem[] = [];
	let cursor: string | null = null;
	do {
		const page: { items: ListedConnectorItem[]; nextCursor: string | null } = await apiV3(
			`/connectors?include=detail&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
		);
		items.push(...page.items);
		cursor = page.nextCursor;
	} while (cursor);
	return items
		.filter((item) => !item.id.startsWith("base:"))
		.sort(inScreenOrder)
		.map(toView);
}

export interface NewConnector {
	name: string;
	url: string;
	authMode?: "auto" | "none" | "token" | "oauth_static";
	token?: string;
	tokenHeader?: string;
	tokenPrefix?: string;
	clientId?: string;
	clientSecret?: string;
	scopes?: string;
}

/** The scopes field's text, split as the server splits it. */
export const scopeList = (text: string): string[] => text.split(/[\s,]+/).filter(Boolean);

function newAuth(input: NewConnector): NonNullable<CreateBody["auth"]> {
	if (input.authMode === "token" || input.token) {
		return {
			type: "key",
			key: input.token ?? "",
			...(input.tokenHeader ? { header: input.tokenHeader } : {}),
			...(input.tokenPrefix !== undefined ? { prefix: input.tokenPrefix } : {}),
		};
	}
	if (input.authMode === "oauth_static") {
		return {
			type: "oauth_client",
			clientId: input.clientId ?? "",
			...(input.clientSecret ? { clientSecret: input.clientSecret } : {}),
		};
	}
	return { type: input.authMode ?? "auto" };
}

export function createConnector(input: NewConnector): Promise<{ name: string }> {
	const scopes = scopeList(input.scopes ?? "");
	const body: CreateBody = {
		name: input.name,
		url: input.url,
		auth: newAuth(input),
		...(scopes.length ? { scopes } : {}),
	};
	return apiV3("/connectors", { method: "POST", body });
}

/** What the user calls the field of a request that failed the contract. */
function fieldLabel(field: string): string | undefined {
	if (field.startsWith("body.scopes")) return m["mcp.connectors.scopes"]();
	const labels: Record<string, () => string> = {
		"body.name": () => m["mcp.connectors.name"](),
		"body.url": () => m["mcp.connectors.url"](),
		"body.auth.key": () => m["mcp.connectors.access_key"](),
		"body.auth.header": () => m["mcp.connectors.header"](),
		"body.auth.clientId": () => m["mcp.connectors.client_id"](),
		"body.auth.clientSecret": () => m["mcp.connectors.client_secret"](),
		"body.key": () => m["mcp.connectors.key_label"](),
	};
	return labels[field]?.();
}

/** The sentence to show for a failed connector call. */
export function connectorSentence(err: unknown, fallback: string): string {
	if (err instanceof ApiV3Error && err.message === CONTRACT_MISMATCH) {
		const field = fieldLabel(err.fields[0] ?? "");
		if (field) return m["mcp.connectors.error.invalid_field"]({ field });
	}
	return errorSentence(err, fallback, (status) => m["mcp.connectors.error.generic"]({ status }));
}

/** Whether a save was refused for the name alone. */
export const isNameTaken = (err: unknown): boolean =>
	err instanceof ApiV3Error && err.code === "conflict" && err.fields.includes("body.name");
