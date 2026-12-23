/**
 * What the request hook does for `/api/v2/code/` by its prefix, `/api/v3` says entry by entry: these
 * hold every entry and route of agents, computers' files and terminals, and schedules to it.
 */
import { describe, expect, it } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { agentApprovalEndpoints } from "#lib/api/v3/agentApprovals.ts";
import { computerId } from "#lib/api/v3/agentCommon.ts";
import { agentSessionEndpoints } from "#lib/api/v3/agentSessions.ts";
import { agentSettingsEndpoints } from "#lib/api/v3/agentSettings.ts";
import { agentTimelineEndpoints } from "#lib/api/v3/agentTimeline.ts";
import { cloudEnvironmentEndpoints } from "#lib/api/v3/cloudEnvironments.ts";
import { defineEndpoint, routeIdOf, type Endpoint } from "#lib/api/v3/define.ts";
import { gitEndpoints } from "#lib/api/v3/git.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import { terminalEndpoints } from "#lib/api/v3/terminals.ts";
import { workspaceFileEndpoints } from "#lib/api/v3/workspaceFiles.ts";
import { workspaceEndpoints } from "#lib/api/v3/workspaces.ts";
import { agentRoute, isAgentRoute, namesComputer, requireAgents } from "../agentRoute.ts";
import { apiRoute, apiRouteBefore } from "../route.ts";

const GUARDED_PATHS =
	/^\/api\/v3\/(agents|workspaces|terminals|cloud-environments|schedules)(\/|$)/;

/** Background access: read and ended without a recent sign-in, as in the web interface. */
const EXEMPT = ["/api/v3/schedules/access"];

const lacksRecentSignIn = (entry: Pick<Endpoint, "area" | "path" | "recentSignIn">) =>
	(entry.area === "agents" || GUARDED_PATHS.test(entry.path)) &&
	!entry.recentSignIn &&
	!EXEMPT.includes(entry.path);

const STEP_3: readonly Endpoint[] = [
	...agentSessionEndpoints,
	...agentTimelineEndpoints,
	...agentApprovalEndpoints,
	...agentSettingsEndpoints,
	...workspaceEndpoints,
	...workspaceFileEndpoints,
	...gitEndpoints,
	...terminalEndpoints,
	...cloudEnvironmentEndpoints,
];

/** Whether an entry of the agents area (or of a step 3 group) is served without its gate. */
function lacksAgentGate(entry: Endpoint, handler: unknown): boolean {
	// Schedules are for chats too, so they never ask for agents; the calls about computers and their
	// browsers are of other areas, open to users without the right.
	const guarded = STEP_3.includes(entry) || entry.area === "agents";
	if (!guarded || entry.area === "schedules") return false;
	return namesComputer(entry) ? !isAgentRoute(handler) : apiRouteBefore(handler) !== requireAgents;
}

const routes = import.meta.glob("/src/routes/api/v3/**/+server.ts", { eager: true }) as Record<
	string,
	Record<string, RequestHandler>
>;
const handlerOf = (entry: Endpoint) =>
	routes[`/src/routes${routeIdOf(entry)}/+server.ts`]?.[entry.method];

// The routes of those paths, the shared code behind them, and each group's own server module.
const sources = import.meta.glob(
	[
		"../../../../../routes/api/v3/{agents,workspaces,terminals,cloud-environments,schedules}/**/*.ts",
		"../{agentRoute,agentSessions,agentTimeline,agentApprovals,agentSettings,workspaces,git,workspaceFiles,terminals,cloudEnvironments,schedules}.ts",
		"../serialize/computerAgent.ts",
		"../../../code/panel/*.ts",
		"!**/*.spec.ts",
	],
	{ query: "?raw", import: "default", eager: true }
) as Record<string, string>;

describe("entries for agents, workspaces, terminals, cloud environments and schedules", () => {
	it("all ask for a recent sign-in", () => {
		expect(ENDPOINTS.filter(lacksRecentSignIn).map((entry) => entry.name)).toEqual([]);
	});

	it("would be caught by area and by path", () => {
		const entry = (area: Endpoint["area"], path: Endpoint["path"]) => ({
			area,
			path,
			recentSignIn: false,
		});
		expect(lacksRecentSignIn(entry("agents", "/api/v3/anything"))).toBe(true);
		for (const path of [
			"/api/v3/agents",
			"/api/v3/workspaces/git",
			"/api/v3/terminals/ticket",
			"/api/v3/cloud-environments",
			"/api/v3/schedules/run",
		] as const) {
			expect(lacksRecentSignIn(entry("account", path))).toBe(true);
		}
		expect(lacksRecentSignIn(entry("schedules", "/api/v3/schedules/access"))).toBe(false);
		expect(lacksRecentSignIn(entry("conversations", "/api/v3/conversations"))).toBe(false);
	});

	it("all pass the right to agents, and take a computer only through agentRoute", () => {
		expect(Object.keys(routes).length).toBeGreaterThan(5);
		const without = ENDPOINTS.filter((entry) => lacksAgentGate(entry, handlerOf(entry)));
		expect(without.map((entry) => entry.name)).toEqual([]);
	});

	it("would catch a route that forgets the right to agents", () => {
		const common = {
			name: "testGate",
			method: "GET",
			path: "/api/v3/agents/gate",
			area: "agents",
			access: "user",
			recentSignIn: true,
			summary: "A test entry.",
			errors: [],
			response: z.object({}),
		} as const;
		const named = defineEndpoint({ ...common, query: z.object({ computerId }) });
		const plain = defineEndpoint(common);
		const answer = () => ({});
		expect(lacksAgentGate(named, apiRoute(named, answer))).toBe(true);
		expect(lacksAgentGate(named, apiRoute(named, answer, { before: requireAgents }))).toBe(true);
		expect(lacksAgentGate(named, agentRoute(named, answer))).toBe(false);
		expect(lacksAgentGate(plain, apiRoute(plain, answer))).toBe(true);
		expect(lacksAgentGate(plain, apiRoute(plain, answer, { before: requireAgents }))).toBe(false);
		const schedule = { ...plain, area: "schedules" } as const;
		expect(lacksAgentGate(schedule, apiRoute(schedule, answer))).toBe(false);
	});

	it("none reads whether the user is an administrator", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(5);
		expect(Object.keys(sources).filter((file) => sources[file].includes("isAdmin"))).toEqual([]);
	});
});
