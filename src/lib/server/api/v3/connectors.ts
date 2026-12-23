/**
 * The connectors of `/api/v3`: what Resources lists, without any address, header or credential.
 * The `.env` servers, the administrator's and the user's own connectors, and the servers on the
 * user's computers.
 */
import { ObjectId } from "mongodb";
import type {
	ConnectorDetailItem,
	ConnectorItem,
	ListedConnectorItem,
} from "#lib/api/v3/connectors.ts";
import { collections } from "#lib/server/database.ts";
import { knownTools } from "#lib/server/mcp/catalogCache.ts";
import { usableBy, viewsFor } from "#lib/server/mcp/connectors.ts";
import {
	baseKey,
	connectorKey,
	isEnabled,
	isLocalKey,
	loadPolicies,
	loadSwitches,
	policyIn,
} from "#lib/server/mcp/deploymentModes.ts";
import { localConnectorViews } from "#lib/server/mcp/local.ts";
import { localTools } from "#lib/server/mcp/localTools.ts";
import { ConnectorRefusal } from "#lib/server/mcp/manage.ts";
import { getMcpServers } from "#lib/server/mcp/registry.ts";
import type { McpConnector, McpConnectorView } from "#lib/types/McpConnector.ts";
import { stripAddress } from "#lib/utils/connectorUrl.ts";
import { ApiProblem } from "./problem.ts";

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

type Settings = NonNullable<ListedConnectorItem["detail"]>;

const NO_SETTINGS = {
	description: null,
	manageable: false,
	appsAllowed: true,
	connected: false,
	credentialStored: false,
	canSignIn: false,
	keyRefused: false,
	keyHelpText: null,
	keyHelpUrl: null,
	lastError: null,
	checkedAt: null,
	updatedAt: null,
};
const NO_AUTH = {
	header: null,
	clientId: null,
	ownClient: false,
	clientSecretStored: false,
	issuer: null,
	scopes: [],
	scopesSupported: [],
};
const AUTH_TYPE = { none: "none", token: "key", oauth: "oauth", "user-key": "own_key" } as const;

const envSettings = (url: string): Settings => ({
	...NO_SETTINGS,
	connected: true,
	url: stripAddress(url),
	auth: { type: "managed", ...NO_AUTH },
});

/** `seen` was made for this user and never for an administrator. */
function rowSettings(seen: McpConnectorView, clientSecretStored: boolean): Settings {
	return {
		...NO_SETTINGS,
		description: seen.description ?? null,
		url: seen.url,
		manageable: seen.manageable,
		appsAllowed: seen.appsAllowed !== false,
		auth: {
			...NO_AUTH,
			type: AUTH_TYPE[seen.auth],
			header: seen.tokenHeader ?? null,
			clientId: seen.clientId ?? null,
			ownClient: seen.registrationSource === "static",
			clientSecretStored,
			issuer: seen.issuer ?? null,
			scopes: seen.scopes ?? [],
			scopesSupported: seen.scopesSupported ?? [],
		},
		connected: seen.connected,
		credentialStored: seen.auth === "none" ? false : seen.connected || Boolean(seen.keyRefused),
		canSignIn: seen.canAuthorize,
		keyRefused: Boolean(seen.keyRefused),
		keyHelpText: seen.keyHelpText ?? null,
		keyHelpUrl: seen.keyHelpUrl ?? null,
		lastError: seen.lastError ?? null,
		checkedAt: seen.checkedAt ?? null,
		updatedAt: seen.updatedAt,
	};
}

/** The connectors among `ids` whose client secret is stored. */
async function withClientSecret(ids: string[]): Promise<Set<string>> {
	const rows = await collections.mcpConnectors
		.find(
			{
				_id: { $in: ids.map((id) => new ObjectId(id)) },
				"registration.clientSecretSealed": { $exists: true },
			},
			{ projection: { _id: 1 } }
		)
		.toArray();
	return new Set(rows.map((row) => row._id.toString()));
}

async function envConnectors(
	locals: App.Locals,
	detailed: boolean
): Promise<ListedConnectorItem[]> {
	const [policies, switches] = await Promise.all([loadPolicies(), loadSwitches(locals.user?._id)]);
	return getMcpServers().flatMap((server): ListedConnectorItem[] => {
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
				...(detailed ? { detail: envSettings(server.url) } : {}),
			},
		];
	});
}

export async function apiConnectors(
	locals: App.Locals,
	{ detailed = false } = {}
): Promise<ListedConnectorItem[]> {
	const userId = locals.user?._id;
	// Never as an administrator: nothing here is changed or seen as one.
	const [env, configured, local] = await Promise.all([
		envConnectors(locals, detailed),
		userId ? viewsFor(userId) : [],
		userId ? localConnectorViews(userId) : [],
	]);
	const secrets = detailed ? await withClientSecret(configured.map((view) => view.id)) : null;
	const positions = new Map<string, number>();
	const extra = (view: McpConnectorView): Partial<ListedConnectorItem> => {
		if (!secrets) return {};
		if (!view.local) return { detail: rowSettings(view, secrets.has(view.id)) };
		const position = positions.get(view.local.deviceId) ?? 0;
		positions.set(view.local.deviceId, position + 1);
		return {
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
	};
	const rows = [...configured, ...local].map((view): ListedConnectorItem => ({
		id: view.key,
		name: view.name,
		kind: view.local ? "computer" : view.scope === "deployment" ? "deployment" : "personal",
		enabled: view.enabled,
		locked: view.mode === "locked",
		status: statusOf(view),
		tools: toolsOf(view.tools),
		...extra(view),
	}));
	return [...env, ...rows].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

const ON_A_COMPUTER =
	"This connector runs on one of your computers. It can be switched on or off and signed in to here; it is set up on the computer.";
const DEPLOYMENT_OWNED =
	"Your administrator manages this connector: you can switch it on or off, and sign in.";
const none = () => new ApiProblem("not_found", "No such connector.");

export function apiUser(locals: App.Locals) {
	if (!locals.user) throw new ApiProblem("forbidden", "Sign in to choose connectors.");
	return locals.user;
}

export type Target =
	| { kind: "base"; id: string; url: string }
	| { kind: "row"; id: string; row: McpConnector; deployment: boolean };

/** A computer's connector the user is offered, or `not_found`. */
export async function computerConnector(locals: App.Locals, id: string): Promise<McpConnectorView> {
	const mine = await localConnectorViews(apiUser(locals)._id);
	const found = mine.find((v) => v.key === id);
	if (!found) throw none();
	return found;
}

/**
 * The connector an id names, among those the user is offered. A computer's is refused here: only
 * the list, the switch, the detail and the sign-in serve those, each on its own.
 */
export async function findConnector(locals: App.Locals, id: string): Promise<Target> {
	const user = apiUser(locals);
	if (isLocalKey(id)) {
		await computerConnector(locals, id);
		throw new ApiProblem("conflict", ON_A_COMPUTER);
	}
	const policies = await loadPolicies();
	if (policyIn(policies, id).mode === "off") throw none();
	const server = getMcpServers().find((s) => baseKey(s.name) === id);
	if (server) return { kind: "base", id, url: server.url };
	const hex = id.startsWith("connector:") ? id.slice("connector:".length) : "";
	const row = ObjectId.isValid(hex) ? await usableBy(hex, user._id) : null;
	// The database reads an id in either case: only the row's own spelling is a key.
	if (!row || connectorKey(row._id.toString()) !== id) throw none();
	return { kind: "row", id, row, deployment: (row.scope ?? "user") === "deployment" };
}

/** For what changes a connector: only the user's own. */
export async function ownConnector(locals: App.Locals, id: string): Promise<McpConnector> {
	const target = await findConnector(locals, id);
	if (target.kind === "base" || target.deployment) {
		throw new ApiProblem("forbidden", DEPLOYMENT_OWNED);
	}
	return target.row;
}

/** For a sign-in or an own key: any connector stored here. */
export async function signInConnector(locals: App.Locals, id: string): Promise<McpConnector> {
	const target = await findConnector(locals, id);
	if (target.kind === "base") {
		throw new ApiProblem("conflict", "This connector takes no sign-in or key from users.");
	}
	return target.row;
}

const emptyDetail = () => ({
	description: null,
	manageable: false,
	appsAllowed: true,
	credentialStored: false,
	canSignIn: false,
	keyRefused: false,
	keyHelpText: null,
	keyHelpUrl: null,
	lastError: null,
	checkedAt: null,
});
const emptyAuth = () => ({
	header: null,
	clientId: null,
	ownClient: false,
	clientSecretStored: false,
	issuer: null,
	scopes: [] as string[],
	scopesSupported: [] as string[],
});

/** As the web's detail sheet: the tools the computer lists now, or why it cannot. */
async function computerDetail(locals: App.Locals, id: string): Promise<ConnectorDetailItem> {
	const view = await computerConnector(locals, id);
	const item = (await apiConnectors(locals)).find((c) => c.id === id);
	const listed = await localTools(apiUser(locals)._id, id);
	if (!item || !listed) throw none();
	const policies = await loadPolicies();
	return {
		...item,
		...emptyDetail(),
		tools: toolsOf(listed.tools),
		description: view.local?.description ?? null,
		url: "",
		appsAllowed: policyIn(policies, id).appsAllowed !== false,
		auth: { ...emptyAuth(), type: view.auth === "oauth" ? "oauth" : "none" },
		connected: view.connected,
		canSignIn: view.canAuthorize,
		updatedAt: null,
		lastError: listed.error ?? null,
	};
}

export async function connectorDetail(
	locals: App.Locals,
	id: string
): Promise<ConnectorDetailItem> {
	if (isLocalKey(id)) return computerDetail(locals, id);
	// Refuses what the user is not offered.
	await findConnector(locals, id);
	const item = (await apiConnectors(locals, { detailed: true })).find((c) => c.id === id);
	if (!item?.detail) throw none();
	const { detail, ...listed } = item;
	return { ...listed, ...detail };
}

/** A refusal of `mcp/manage.ts`, as the API words it. */
export async function orProblem<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (err) {
		if (!(err instanceof ConnectorRefusal)) throw err;
		const options = err.field ? { fields: [`body.${err.field}`] } : {};
		if (err.status === 502) {
			throw new ApiProblem("upstream_error", "Could not start the sign-in with that server.");
		}
		if (err.status === 404) throw none();
		if (err.status === 503) throw new ApiProblem("unavailable", err.message);
		// Without a field, it is the connector's state that refuses, not the request's shape.
		const code = err.status === 409 || !err.field ? "conflict" : "invalid_request";
		throw new ApiProblem(code, err.message, options);
	}
}
