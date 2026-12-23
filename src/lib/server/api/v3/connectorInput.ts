/** An app's `auth` object as the fields `mcp/manage.ts` takes. */
import type { z } from "zod";
import type { createConnectorEndpoint, updateConnectorEndpoint } from "#lib/api/v3/connectors.ts";
import type { ConnectorChanges, NewConnector } from "#lib/server/mcp/manage.ts";
import { sealingAvailable } from "#lib/server/mcp/secretBox.ts";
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

function requireSealing(): void {
	if (!sealingAvailable()) {
		throw new ApiProblem("unavailable", "This server cannot store connector credentials.");
	}
}

export function newConnector(body: Create): NewConnector {
	const auth = body.auth ?? { type: "auto" };
	refuseScopes(body.scopes, auth.type);
	requireSealing();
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

/** The changes `body` asks of a connector that authenticates by `current`. */
export function connectorChanges(body: Update, current: string): ConnectorChanges {
	const { auth } = body;
	refuseScopes(body.scopes, auth?.type ?? (current === "token" ? "key" : undefined));
	const changes: ConnectorChanges = {
		name: body.name,
		url: body.url,
		description: body.description,
		scopes: body.scopes?.join(" "),
		appsAllowed: body.appsAllowed,
	};
	if (auth?.type === "none") {
		if (current === "oauth") {
			throw new ApiProblem("invalid_request", "This server asks users to sign in.", {
				fields: ["body.auth.type"],
			});
		}
		changes.clearToken = true;
	} else if (auth?.type === "key") {
		if (!auth.key && current !== "token") {
			throw new ApiProblem("invalid_request", "Send the key.", { fields: ["body.auth.key"] });
		}
		if (auth.key) requireSealing();
		changes.token = auth.key;
		changes.tokenHeader = auth.header;
		changes.tokenPrefix =
			auth.prefix ?? (auth.header === undefined ? undefined : prefixFor(auth.header));
	} else if (auth?.type === "oauth_client") {
		if (auth.clientSecret) requireSealing();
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
