/**
 * What the request hook does for `/api/v2/code/` by its prefix, `/api/v3` says entry by entry: these
 * hold every entry and route of agents, computers' files and terminals, and schedules to it.
 */
import { describe, expect, it } from "vitest";
import type { Endpoint } from "#lib/api/v3/define.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";

const GUARDED_PATHS =
	/^\/api\/v3\/(agents|workspaces|terminals|cloud-environments|schedules)(\/|$)/;

/** Background access: read and ended without a recent sign-in, as in the web interface. */
const EXEMPT = ["/api/v3/schedules/access"];

const lacksRecentSignIn = (entry: Pick<Endpoint, "area" | "path" | "recentSignIn">) =>
	(entry.area === "agents" || GUARDED_PATHS.test(entry.path)) &&
	!entry.recentSignIn &&
	!EXEMPT.includes(entry.path);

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

	it("none reads whether the user is an administrator", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(5);
		expect(Object.keys(sources).filter((file) => sources[file].includes("isAdmin"))).toEqual([]);
	});
});
