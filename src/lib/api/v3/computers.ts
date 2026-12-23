/** The user's computers: one list, whatever each is used for. */
import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

const upgradeRun = z
	.object({
		state: openEnum(["running", "done", "failed"]),
		targetVersion: z.string(),
		startedAt: z.string(),
	})
	.meta({ id: "ComputerUpgradeRun" });

const galopin = z
	.object({
		version: z.string().nullable().describe("Null until the computer has said."),
		upgrade: z
			.object({
				available: z.boolean().describe("It is older than this server asks for."),
				possible: z.boolean().describe("`POST /computers/upgrade` would start one now."),
				how: openEnum([
					"button",
					"desktop_app",
					"mac_app",
					"docker",
					"launchd",
					"foreground",
					"curl",
				])
					.nullable()
					.describe(
						"How it is upgraded, when one is available: `button` is `POST /computers/upgrade`; the others are done on the computer."
					),
				run: upgradeRun.optional().describe("The one started from Cerea, while it is shown."),
			})
			.meta({ id: "ComputerUpgrade" }),
	})
	.meta({ id: "ComputerGalopin" });

const agents = z
	.object({
		used: z.boolean().describe("It runs coding agents, or waits to."),
		switchable: z.boolean().describe("`PATCH /computers` with `agents` can change `used`."),
		reason: openEnum([
			"not_available",
			"not_confirmed",
			"enroll_again",
			"cloud_environment",
			"browser",
			"connectors_only",
			"connectors_unavailable",
		])
			.nullable()
			.describe(
				"Why it is not switchable. `not_available`: coding agents are not available to the user. `connectors_only`: the computer never offered agents. `connectors_unavailable`: off would leave nothing to use it for."
			),
		neverReview: z
			.boolean()
			.describe("The automatic reviewer never answers this computer's requests."),
	})
	.meta({ id: "ComputerAgents" });

const server = z
	.object({
		id: z.string().describe("The connector's id, as `GET /connectors` has it."),
		name: z.string(),
		transport: openEnum(["stdio", "http", "sse"]),
		state: openEnum(["ready", "disabled", "invalid", "needs-login", "offline"]),
		description: z.string().nullable(),
		detail: z.string().nullable().describe("Why it is in this state."),
		allowedTools: z.array(z.string()).nullable().describe("Null: every tool it has."),
	})
	.meta({ id: "ComputerServer" });

const connectors = z
	.object({
		servers: z
			.array(server)
			.describe("The connectors it offers. Empty while it waits for confirmation."),
		browser: openEnum(["ready", "busy", "offline", "problem"])
			.nullable()
			.describe("Its browser, when it has one."),
		browserDefault: z.boolean().describe("The user's default computer for browsing."),
		offered: z
			.boolean()
			.describe(
				"It is one of the computers that offer connectors, even while `servers` is empty. False when connectors on computers are off for the server."
			),
		browserReason: openEnum(["outdated"])
			.nullable()
			.describe(
				"Why its browser cannot be used, when known, while `browser` is `problem` or `offline`. `outdated`: it is an old one that chats cannot use; `galopin browser setup` on the computer replaces it."
			),
	})
	.meta({ id: "ComputerConnectors" });

const computer = z
	.object({
		id: z.string(),
		name: z.string(),
		kind: openEnum(["computer", "cloud_environment", "browser"]),
		system: z
			.string()
			.nullable()
			.describe("Such as `linux`, `darwin` or `windows`. Null until the computer has said."),
		pending: z
			.boolean()
			.describe("It waits for the user's confirmation (`POST /computers/confirm`)."),
		enrollAgain: openEnum(["issuer_changed", "revoked"])
			.nullable()
			.describe("It must be enrolled again on the computer itself."),
		removable: z.boolean().describe("`DELETE /computers` removes it."),
		online: z.boolean(),
		lastSeenAt: z.string().nullable(),
		createdAt: z.string(),
		updatedAt: z
			.string()
			.describe(
				"For ordering only: when the computer's record was last written, which every connection does. Not when something shown here changed: its connectors, its default browser and whether it is online can change without moving it."
			),
		galopin: galopin.optional().describe("Absent for a browser, and without coding agents."),
		agents,
		connectors,
	})
	.meta({ id: "Computer" });

export type ComputerItem = z.input<typeof computer>;

const id = z.string().min(1).max(64);
const ref = z.object({ id });

const common = { area: "computers", access: "user" } as const;

export const listComputersEndpoint = defineEndpoint({
	...common,
	name: "listComputers",
	method: "GET",
	path: "/api/v3/computers",
	summary:
		"The user's computers, by name. Not found only when coding agents are not available to the user and connectors on computers are off for the whole server. `me.features.localConnectors` says whether the user may use those connectors: it can be false, with `me.features.agents` false too, while this still answers, as the web interface lists them.",
	recentSignIn: false,
	query: z.object(pageQuery(50, 100)),
	errors: ["forbidden", "not_found", "invalid_cursor"],
	response: pageOf(computer),
});

export const updateComputerEndpoint = defineEndpoint({
	...common,
	name: "updateComputer",
	method: "PATCH",
	path: "/api/v3/computers",
	summary:
		"Change one computer. Only the fields sent change. Every change needs a sign-in from the last 7 days. `forbidden`: coding agents are not available to the user. `computer_not_for_agents`: this computer cannot run them.",
	recentSignIn: true,
	body: z.object({
		id,
		agents: z
			.boolean()
			.optional()
			.describe("Use it for coding agents. Off, it stays for its connectors."),
		neverReview: z.boolean().optional(),
	}),
	maxBodyBytes: 4096,
	errors: [
		"not_found",
		"forbidden",
		"conflict",
		"computer_not_confirmed",
		"computer_not_for_agents",
		"connectors_unavailable",
	],
	response: computer,
});

export const removeComputerEndpoint = defineEndpoint({
	...common,
	name: "removeComputer",
	method: "DELETE",
	path: "/api/v3/computers",
	summary:
		"Remove a computer: all its access ends. A cloud environment answers `conflict`: it goes with its container.",
	recentSignIn: false,
	query: ref,
	status: 204,
	errors: ["forbidden", "not_found", "conflict"],
	response: z.undefined(),
});

export const confirmComputerEndpoint = defineEndpoint({
	...common,
	name: "confirmComputer",
	method: "POST",
	path: "/api/v3/computers/confirm",
	summary:
		"Confirm a waiting computer: the user's own proof that it is theirs. Ask them to check its name first; never confirm on your own.",
	recentSignIn: true,
	body: ref,
	maxBodyBytes: 4096,
	errors: ["forbidden", "not_found", "computer_not_pending"],
	response: computer,
});

export const upgradeComputerEndpoint = defineEndpoint({
	...common,
	name: "upgradeComputer",
	method: "POST",
	path: "/api/v3/computers/upgrade",
	summary:
		"Upgrade galopin on a computer in place. It has started when this answers; follow `galopin.upgrade.run`.",
	recentSignIn: true,
	body: ref,
	maxBodyBytes: 4096,
	errors: [
		"forbidden",
		"not_found",
		"computer_not_confirmed",
		"computer_offline",
		"computer_up_to_date",
		"upgrade_unavailable",
		"upgrade_running",
		"unavailable",
		"upstream_error",
	],
	response: z.object({
		upgrade: upgradeRun,
		unconfirmed: z
			.boolean()
			.describe("The connection dropped before the computer answered: it may not have started."),
	}),
});
