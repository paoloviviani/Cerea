/**
 * Where a connector sign-in that an app started ends (`/mcp/callback`): says whether the user is
 * signed in to the connector, and that they can go back to the app. It never sends the browser to
 * an app's own address. The query only chooses the words: success is shown when the user's
 * sign-in is really stored.
 */
import { loginEnabled } from "#lib/server/auth.ts";
import { collections } from "#lib/server/database.ts";
import { findOwnedRow } from "#lib/server/identity/ownedRow.ts";
import { usableBy } from "#lib/server/mcp/connectors.ts";
import { isLocalKey } from "#lib/server/mcp/deploymentModes.ts";
import { localConnectorViews } from "#lib/server/mcp/local.ts";
import { resumePath } from "#lib/server/mcp/signedInPage.ts";
import { signInIsFor } from "#lib/server/mcp/signInRow.ts";
import { base } from "#lib/utils/base.ts";

export const csr = false;

const PROBLEMS = ["declined", "wrong-user", "no-session"] as const;
type Problem = (typeof PROBLEMS)[number] | "failed";

/** The sign-in of the callback this page was reached from, to return to once signed in. */
function resumeLink(resume: string | null): string | undefined {
	const path = resumePath(resume);
	return path && `${base}/login?${new URLSearchParams({ next: path })}`;
}

export const load = async ({ url, locals }) => {
	const detail = url.searchParams.get("mcpDetail");
	const problem: Problem = PROBLEMS.find((p) => p === detail) ?? "failed";
	const user = locals.user;
	if (!user && loginEnabled) {
		const declined = problem === "declined";
		return {
			connected: false,
			name: null,
			problem: declined ? problem : ("no-session" as const),
			signIn: declined ? undefined : resumeLink(url.searchParams.get("resume")),
		};
	}
	const id = url.searchParams.get("mcpConnector") ?? "";
	// A computer's connector: the computer holds the tokens, so its own state says it.
	if (user && isLocalKey(id)) {
		const found = (await localConnectorViews(user._id)).find((v) => v.key === id);
		return {
			connected: url.searchParams.get("mcp") === "connected" && found?.local?.state === "ready",
			name: found?.name ?? null,
			problem,
			signIn: undefined,
		};
	}
	const connector = user ? await usableBy(id, user._id) : null;
	const row =
		user && connector
			? await findOwnedRow(collections.mcpTokens, user._id, { connectorId: connector._id })
			: null;
	const connected =
		url.searchParams.get("mcp") === "connected" &&
		connector !== null &&
		row !== null &&
		signInIsFor(row, connector);
	return { connected, name: connector?.name ?? null, problem, signIn: undefined };
};
