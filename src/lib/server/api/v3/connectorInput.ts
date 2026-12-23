/** An app's `auth` object as the fields `mcp/manage.ts` takes. */
import type { z } from "zod";
import type { createConnectorEndpoint, updateConnectorEndpoint } from "#lib/api/v3/connectors.ts";
import type { ConnectorChanges, NewConnector } from "#lib/server/mcp/manage.ts";
import { sealingAvailable } from "#lib/server/mcp/secretBox.ts";
import type { McpConnector } from "#lib/types/McpConnector.ts";
import { ApiProblem } from "./problem.ts";

type Create = z.output<typeof createConnectorEndpoint.body>;
type Update = z.output<typeof updateConnectorEndpoint.body>;

const prefixFor = (header: string) => (/^authorization$/i.test(header) ? "Bearer " : "");

function refuseScopes(scopes: string[] | undefined, authType: string | undefined): void {
	if (scopes?.length && (authType === "none" || authType === "key")) {
		throw new ApiProblem("invalid_request", "Scopes are only for signing in.", {
			fields: ["body.scopes"],
		});
	}
}

// The web interface keeps the sentences and the choices it had before it called this API.
const isWeb = (locals: App.Locals) => !locals.appSignIn;

function requireSealing(locals: App.Locals): void {
	if (!sealingAvailable()) {
		throw new ApiProblem(
			"unavailable",
			isWeb(locals)
				? "This deployment has no CHAT_SECRET_KEY, so connector credentials cannot be stored."
				: "This server cannot store connector credentials."
		);
	}
}

export function newConnector(body: Create, locals: App.Locals): NewConnector {
	const auth = body.auth ?? { type: "auto" };
	refuseScopes(body.scopes, auth.type);
	requireSealing(locals);
	const base = {
		name: body.name,
		url: body.url,
		description: body.description,
		scopes: body.scopes?.join(" "),
		scope: "user" as const,
	};
	if (auth.type === "key") {
		return {
			...base,
			authMode: "token",
			token: auth.key,
			tokenHeader: auth.header,
			tokenPrefix: auth.prefix ?? prefixFor(auth.header ?? "Authorization"),
		};
	}
	if (auth.type === "oauth_client") {
		return {
			...base,
			authMode: "oauth_static",
			clientId: auth.clientId,
			clientSecret: auth.clientSecret,
		};
	}
	return { ...base, authMode: auth.type };
}

const originOf = (url: string) => new URL(url).origin;

/** A new address must come with what may be sent there. */
function refuseCarriedSecret(body: Update, current: McpConnector): void {
	const { auth } = body;
	if (!body.url || body.url === current.url) return;
	if (
		current.auth === "token" &&
		current.tokenSealed &&
		originOf(body.url) !== originOf(current.url)
	) {
		if (auth?.type === "none" || auth?.type === "oauth_client") return;
		if (auth?.type === "key" && auth.key) return;
		throw new ApiProblem(
			"invalid_request",
			"The new address is another server: send its key, its client, or `auth` of type `none`.",
			{ fields: ["body.auth.key"] }
		);
	}
	// A client the user registered is dropped with the old address, on the same server too.
	const { registration } = current;
	if (registration?.source === "static" && !auth) {
		throw new ApiProblem(
			"invalid_request",
			"For a new address, send its client, or `auth` of type `none`.",
			{ fields: [`body.auth.${registration.clientSecretSealed ? "clientSecret" : "clientId"}`] }
		);
	}
}

/** The changes `body` asks of the connector `current`. */
export function connectorChanges(
	body: Update,
	current: McpConnector,
	locals: App.Locals
): ConnectorChanges {
	const { auth } = body;
	if (!isWeb(locals)) refuseCarriedSecret(body, current);
	refuseScopes(body.scopes, auth?.type ?? (current.auth === "token" ? "key" : undefined));
	const changes: ConnectorChanges = {
		name: body.name,
		url: body.url,
		description: body.description,
		scopes: body.scopes?.join(" "),
		appsAllowed: body.appsAllowed,
	};
	if (auth?.type === "none") {
		// For a server that no longer asks for a sign-in. With a new address it is asked instead.
		if (current.auth === "oauth") changes.noSignIn = true;
		changes.clearToken = true;
	} else if (auth?.type === "key") {
		if (!auth.key && current.auth !== "token") {
			throw new ApiProblem("invalid_request", "Send the key.", { fields: ["body.auth.key"] });
		}
		if (auth.key) requireSealing(locals);
		changes.token = auth.key;
		changes.tokenHeader = auth.header;
		// Absent means unchanged. Only another header brings its own prefix.
		const otherHeader =
			auth.header !== undefined &&
			auth.header.toLowerCase() !== (current.tokenHeader || "Authorization").toLowerCase();
		changes.tokenPrefix =
			auth.prefix ?? (otherHeader ? prefixFor(auth.header as string) : undefined);
	} else if (auth?.type === "oauth_client") {
		if (auth.clientSecret) requireSealing(locals);
		changes.clientId = auth.clientId;
		changes.clientSecret = auth.clientSecret;
	}
	return changes;
}

/** Whether the request asks for anything beyond the switch. */
export function changesAnything(body: Update): boolean {
	return Object.entries(body).some(
		([name, value]) => name !== "id" && name !== "enabled" && value !== undefined
	);
}
