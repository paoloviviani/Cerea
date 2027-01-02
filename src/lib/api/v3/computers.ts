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

/** What a computer's engine can do. Each is false on a galopin that predates it. */
const engineCapabilities = z
	.object({
		files: z.boolean().describe("A prompt may carry files."),
		images: z.boolean().describe("A prompt may carry pictures."),
		usage: z.boolean().describe("It reports what a session used."),
		compact: z.boolean().describe("A session can be compacted."),
		revert: z.boolean().describe("A session can be taken back to before a message."),
		revertFiles: z.boolean().describe("Doing so restores files too, in a git repository."),
		revertPreview: z.boolean().describe("It can name the files a rollback would restore."),
		unrevert: z.boolean().describe("It can be undone."),
		fork: z.boolean().describe("A handoff can copy the session up to a turn."),
		efforts: z.boolean().describe("A thinking effort can be set."),
		plan: z.boolean().describe("A session can be held to Plan."),
		steer: z.boolean().describe("A message sent during a turn joins it."),
		queue: z.boolean().describe("A message sent during a turn waits for it to end."),
		showUser: z.boolean().describe("The agent can show the user a file."),
	})
	.meta({ id: "ComputerEngineCapabilities" });

const engine = z
	.object({
		id: z.string(),
		version: z.string(),
		engine: z
			.string()
			.optional()
			.describe(
				"Which agent it is: `opencode`, `vibe`, `goose` or `claude`. Absent on an older galopin."
			),
		default: z.boolean().describe("A session that names no engine runs on this one."),
		capabilities: engineCapabilities,
	})
	.meta({ id: "ComputerEngine" });

const machineCapabilities = z
	.object({
		files: z.boolean().describe("Files can be browsed."),
		fileSearch: z.boolean(),
		fileWatch: z.boolean().describe("Changes of files can be followed."),
		fileWrite: z.boolean().describe("Files can be saved."),
		fileUpload: z.boolean(),
		fileDownload: z.boolean(),
		folderDownload: z.boolean().describe("A folder can be downloaded as a zip."),
		fileDelete: z.boolean(),
		git: z.boolean(),
		terminal: z.boolean(),
		sessionChanges: z.boolean().describe("It says what the agent changed in one turn."),
		delegateProfiles: z.boolean(),
		modelRefresh: z.boolean().describe("`GET /agents/engines/models` takes `refresh`."),
		agents: z
			.boolean()
			.describe(
				"It lists the agents it found (`GET /agents/installed`), and a profile can name one."
			),
	})
	.meta({ id: "ComputerCapabilities" });

const policy = z
	.object({
		files: openEnum(["read", "off"]),
		fileWrite: openEnum(["allowed", "denied"]),
		terminal: openEnum(["allowed", "denied"]),
		agentTools: openEnum(["allowed", "denied"]),
		permissionCeiling: z
			.record(z.string(), openEnum(["ask", "deny"]))
			.describe(
				"The most a session may be allowed there, by permission; `*` is every one not named. Empty: no limit known."
			),
		ownModelsPaired: z
			.boolean()
			.describe(
				"Paired to keep its own models, those outside Pystino. They are held back while `me.features.agentOwnModels` is false."
			),
	})
	.meta({ id: "ComputerPolicy" });

const runMode = openEnum([
	"service",
	"system_service",
	"terminal",
	"mac_app",
	"desktop_app",
	"docker",
]).optional();

const agentDetail = z
	.object({
		machineId: z
			.string()
			.describe(
				"Identifies the computer galopin runs on, with the id it enrolled with. Not a secret that signs anything in, but do not log it or share it."
			),
		engines: z.array(engine),
		capabilities: machineCapabilities,
		policy: policy.describe(
			"The computer's own say over what may be done there. It enforces this itself."
		),
		credential: openEnum(["ok", "expiring", "expired"]).describe("Its sign-in to this server."),
		runMode: runMode.describe("How galopin is kept running there, when it says."),
		cloudEnvironmentId: z.string().optional(),
		web: z
			.object({
				workspaceRoots: z.array(z.string()),
				agentContainer: z.boolean().optional(),
				agentUpgrade: z.object({ inPlace: z.boolean(), reason: z.string() }).optional(),
				agentRunMode: z.string().optional(),
				upgradedVersion: z.string().optional(),
			})
			.optional()
			.describe("Only for the web interface's own session. No part of the contract."),
	})
	.meta({ id: "ComputerAgentDetail" });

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
		neverReview: z.boolean().describe("The approval model never answers this computer's requests."),
		detail: agentDetail
			.optional()
			.describe(
				"With `include=agents`, for a computer that runs coding agents, when they are available to the user."
			),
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
			.describe("No longer sent: always null. Kept for older apps."),
	})
	.meta({ id: "ComputerConnectors" });

const computer = z
	.object({
		id: z.string(),
		name: z.string(),
		machineId: z
			.string()
			.describe(
				"Identifies the computer galopin runs on: the id it gave itself when it was enrolled, in the file `machine-id` of its folder, which is how an app finds its own computer (a name is not unique). Not a secret that signs anything in, but do not log it or share it."
			),
		kind: openEnum(["computer", "cloud_environment", "browser"]),
		system: z
			.string()
			.nullable()
			.describe("Such as `linux`, `darwin` or `windows`. Null until the computer has said."),
		runMode: runMode.describe(
			"How galopin is kept running there, when it says; `desktop_app` is the Cerea desktop app. The computer's own word: show it, decide nothing by it."
		),
		pending: z
			.boolean()
			.describe(
				"It waits for the user's confirmation. For a computer with coding agents (`agents.used`) that is a click in the web interface: open `<issuer>/code` in the browser, with `issuer` from the discovery document, and the `computer` event tells when it is done. An app that ships galopin avoids the wait by giving galopin a pairing code (`POST /computers/pairing-code`)."
			),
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
	query: z.object({
		...pageQuery(50, 100),
		include: z
			.enum(["agents"])
			.optional()
			.describe(
				"`agents`: also what a session screen needs, in `agents.detail`. Needs a sign-in from the last 7 days. The computers are not asked for their connectors: `connectors` is what each last said."
			),
	}),
	errors: ["forbidden", "not_found", "invalid_cursor", "reauth_required"],
	response: pageOf(computer).extend({
		removedIds: z
			.array(z.string())
			.optional()
			.describe(
				"With `include=agents`, on the first page: the ids of the computers the user removed. Their sessions are gone for good, so an app can drop what it still shows of them. A computer missing from `items` that is not here was not removed: the user may only not have the right to see it now. One paired again has a new id."
			),
	}),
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
		"Confirm a waiting computer: the user's own proof that it is theirs. A computer with coding agents is confirmed only in the web interface: an app gets `confirm_in_browser`, and opens `<issuer>/code` in the browser instead. An app that ships galopin avoids the wait by giving galopin a pairing code (`POST /computers/pairing-code`).",
	recentSignIn: true,
	body: ref,
	maxBodyBytes: 4096,
	errors: ["forbidden", "not_found", "confirm_in_browser", "computer_not_pending"],
	response: computer,
});

export const createPairingCodeEndpoint = defineEndpoint({
	...common,
	name: "createPairingCode",
	method: "POST",
	path: "/api/v3/computers/pairing-code",
	summary:
		"A one-time code that pairs a computer with coding agents with no Confirm: hand it to galopin in the environment variable `GALOPIN_PAIR_CODE` when it enrolls. It works once, for 15 minutes, for a computer signed in as this user, and stops working when the sign-in that asked for it ends or a computer of the user's is removed. `forbidden`: coding agents are not available to the user.",
	recentSignIn: true,
	errors: ["forbidden", "not_found"],
	response: z.object({
		code: z.string().describe("A secret: do not log it or store it."),
		expiresAt: z.string(),
	}),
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
