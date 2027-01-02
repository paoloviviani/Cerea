/** Settings of the user's agents (`/api/v3/agents`): connectors, auto-approval, profiles. */
import { z } from "zod";
import {
	INSTRUCTIONS_MAX,
	THRESHOLD_MAX,
	THRESHOLD_MIN,
	type ReviewAnswerer,
} from "#lib/types/AgentReview.ts";
import {
	MAX_DELEGATE_PROFILES,
	PERMISSION_CLASSES,
	PERMISSION_STEPS,
} from "#lib/types/machineProtocolConstants.ts";
import { codeId, computerId, COMPUTER_CALL_ERRORS, COMPUTER_ERRORS } from "./agentCommon.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

const agentId = codeId.max(200).describe("The session, from `GET /agents`.");
const common = { area: "agents", access: "user", recentSignIn: true } as const;

/** As `MAX_SESSION_CONNECTORS`, which is server code. */
const MAX_CONNECTOR_KEYS = 200;
const connectorKeys = z.array(z.string().min(1).max(300)).max(MAX_CONNECTOR_KEYS);

// -- connectors ---------------------------------------------------------------------------------

const connectorOption = z
	.object({
		key: z.string().describe("What to send in `keys`."),
		name: z.string(),
		kind: openEnum(["base", "connector", "local"], "`local`: a computer's own server."),
		summary: z.string(),
		detail: z.string().optional().describe("Show after the name."),
		unavailable: openEnum(["switched off", "needs sign-in", "same name"])
			.optional()
			.describe("Why it cannot be used now."),
		locked: z.boolean().optional().describe("The deployment keeps it on in chats."),
	})
	.meta({ id: "AgentConnectorOption" });

export const getAgentConnectorsEndpoint = defineEndpoint({
	...common,
	name: "getAgentConnectors",
	method: "GET",
	path: "/api/v3/agents/connectors",
	summary:
		"The connectors the user's agents may use, and those that could be added. A connected computer is asked for its own servers, with a short time limit; otherwise the last known ones are listed.",
	errors: [],
	response: z.object({
		options: z.array(connectorOption).describe("Cerea's connectors."),
		computers: z.array(
			z.object({
				computerId: z.string(),
				name: z.string(),
				options: z.array(connectorOption),
			})
		),
		selected: z.array(z.string()).describe("The keys on the user's list."),
		appsToo: z.boolean().describe("Apps on the user's computers may use the list too."),
	}),
});

export const updateAgentConnectorsEndpoint = defineEndpoint({
	...common,
	name: "updateAgentConnectors",
	method: "PATCH",
	path: "/api/v3/agents/connectors",
	summary: "Change the list (`keys` replaces it; empty clears it), the `appsToo` switch, or both.",
	body: z
		.object({ keys: connectorKeys.optional(), appsToo: z.boolean().optional() })
		.refine((body) => body.keys !== undefined || body.appsToo !== undefined),
	errors: [],
	response: z.object({ selected: z.array(z.string()), appsToo: z.boolean() }),
});

export const getSessionConnectorsEndpoint = defineEndpoint({
	...common,
	name: "getSessionConnectors",
	method: "GET",
	path: "/api/v3/agents/session-connectors",
	summary:
		"The connectors sessions on a computer inherit from the user's list, and which of them one session has on.",
	query: z.object({ computerId, agentId: agentId.optional() }),
	errors: COMPUTER_ERRORS,
	response: z.object({
		options: z.array(connectorOption),
		selected: z.array(z.string()).describe("Empty without `agentId`."),
	}),
});

export const setSessionConnectorsEndpoint = defineEndpoint({
	...common,
	name: "setSessionConnectors",
	method: "PUT",
	path: "/api/v3/agents/session-connectors",
	summary:
		"Set what one session has on. It can only narrow the user's list: a key that is not inherited is refused.",
	body: z.object({ computerId, agentId, keys: connectorKeys }),
	errors: COMPUTER_ERRORS,
	response: z.object({ selected: z.array(z.string()) }),
});

// -- auto-approval ------------------------------------------------------------------------------

const ANSWERERS = ["run", "reviewer", "you", "rules"] as const satisfies readonly ReviewAnswerer[];

const perClass = z
	.record(z.string(), openEnum(ANSWERERS))
	.describe(
		`Who answers each kind of request in Auto: \`run\` (nobody is asked), \`reviewer\`, \`you\`, or \`rules\` (only for \`outside\`). Fixed: it depends only on whether there is an approval model. Kinds: ${PERMISSION_CLASSES.join(", ")}.`
	);

const step = `\`deny\` (Plan), \`ask\`, \`auto\` or \`allow\``;

export const autoApprovalSchema = z
	.object({
		settings: z.object({
			enabled: z.boolean().describe("The approval model is on: a model is chosen."),
			decisionModelId: z.string().nullable(),
			threshold: z.number().describe("The probability at or above which an action is allowed."),
			instructions: z.string().describe("The user's own policy text; empty means the default one."),
			perClass,
			sessionStartStep: openEnum(
				PERMISSION_STEPS as ["deny", "ask", "auto", "allow"],
				`What new sessions begin in: ${step}.`
			),
			sessionStartModel: z.string().nullable().describe("Null: the computer's default."),
		}),
		sessionModels: z
			.array(z.object({ id: z.string(), name: z.string() }))
			.describe("What `sessionStartModel` may be."),
		frame: z
			.object({
				defaultInstructions: z.string(),
				top: z.string(),
				bottom: z.string(),
				exampleWithContext: z.object({ command: z.string(), input: z.string() }),
			})
			.describe("The policy text and the fixed text around it, to show the user."),
		deploymentEnabled: z.boolean().describe("The administrator allows an approval model."),
		killSwitchOn: z.boolean().describe("The deployment has switched the approval model off."),
		decisionModels: z.array(z.string()),
		catalogue: openEnum(["ok", "unreachable", "no_gateway"]),
	})
	.meta({ id: "AutoApproval" });

export const getAutoApprovalEndpoint = defineEndpoint({
	...common,
	name: "getAutoApproval",
	method: "GET",
	path: "/api/v3/agents/auto-approval",
	summary: "The user's auto-approval settings.",
	errors: [],
	response: autoApprovalSchema,
});

export const updateAutoApprovalEndpoint = defineEndpoint({
	...common,
	name: "updateAutoApproval",
	method: "PATCH",
	path: "/api/v3/agents/auto-approval",
	summary:
		"Change the settings sent; the rest stay. A model turns the approval model on, `null` turns it off. It takes effect on sessions on Auto at once: confirm it with the user.",
	body: z.object({
		enabled: z.boolean().optional().describe("`false` clears the model."),
		decisionModelId: z.string().trim().max(200).nullable().optional(),
		threshold: z.number().optional().describe(`${THRESHOLD_MIN} to ${THRESHOLD_MAX}.`),
		instructions: z
			.string()
			.max(INSTRUCTIONS_MAX + 200)
			.optional()
			.describe(`At most ${INSTRUCTIONS_MAX} characters; empty is the default policy.`),
		sessionStartStep: z.enum(PERMISSION_STEPS as [string, ...string[]]).optional(),
		sessionStartModel: z.string().trim().min(1).max(200).nullable().optional(),
	}),
	errors: [],
	response: autoApprovalSchema,
});

export const getAutoApprovalStatusEndpoint = defineEndpoint({
	...common,
	name: "getAutoApprovalStatus",
	method: "GET",
	path: "/api/v3/agents/auto-approval/status",
	summary: "What to show where a session's permissions are chosen.",
	errors: [],
	response: z.object({
		available: z.boolean().describe("Auto has an approval model behind it for this user."),
		perClass,
		degraded: z
			.boolean()
			.describe("The approval model keeps failing: requests come to the user for now."),
		noDecisionModel: z
			.boolean()
			.describe("No decision model can act as the approval model: Auto behaves as Ask."),
		sessionStart: z.object({
			step: openEnum(PERMISSION_STEPS as ["deny", "ask", "auto", "allow"], `${step}.`),
			modelId: z.string().nullable(),
		}),
	}),
});

export const testAutoApprovalEndpoint = defineEndpoint({
	...common,
	name: "testAutoApproval",
	method: "POST",
	path: "/api/v3/agents/auto-approval/test",
	summary:
		"Try a model, threshold and instructions on the standard cases; what is not sent is the user's saved value. It uses the model as the user, records nothing and saves nothing.",
	body: z.object({
		decisionModelId: z.string().trim().min(1).max(200),
		threshold: z.number().min(THRESHOLD_MIN).max(THRESHOLD_MAX).optional(),
		instructions: z.string().max(INSTRUCTIONS_MAX).optional(),
	}),
	errors: ["unavailable"],
	response: z.object({
		passed: z.boolean().describe("Every key case went as expected."),
		cases: z.array(
			z.object({
				id: z.string(),
				label: z.string(),
				key: z.boolean().describe("Judged pass or fail; the others are examples."),
				expected: openEnum(["allow", "escalate"]).optional(),
				got: openEnum(["allow", "escalate", "error"]),
				probability: z.number().nullable(),
				ok: z.boolean().optional(),
			})
		),
	}),
});

// -- the reviewer's log -------------------------------------------------------------------------

const OUTCOMES = ["allowed", "escalated", "error", "read-only"] as const;

export const reviewLogEntrySchema = z
	.object({
		id: z.string(),
		time: z.string(),
		computerId: z.string(),
		computerName: z.string(),
		agentId: z.string(),
		class: openEnum(PERMISSION_CLASSES),
		summary: z.string().describe("The command or path, cut short."),
		probability: z.number().nullable(),
		outcome: openEnum(OUTCOMES),
		reason: z.string(),
		applied: z.boolean().describe("The answer reached the computer."),
		modelId: z.string(),
	})
	.meta({ id: "ReviewLogEntry" });

export const listReviewLogEndpoint = defineEndpoint({
	...common,
	name: "listReviewLog",
	method: "GET",
	path: "/api/v3/agents/review-log",
	summary:
		"What the approval model decided about the user's own computers, newest first. Kept 90 days.",
	query: z.object({
		// Not `computerId`: it narrows the user's own log, and no computer is asked.
		onComputerId: z.string().min(1).max(64).optional().describe("Only this computer's."),
		outcome: z.enum(OUTCOMES).optional(),
		class: z.enum(PERMISSION_CLASSES).optional(),
		...pageQuery(50),
	}),
	errors: ["not_found", "invalid_cursor"],
	response: pageOf(reviewLogEntrySchema),
});

// -- delegate profiles --------------------------------------------------------------------------

const profileEngine = z
	.string()
	.max(32)
	.optional()
	.describe(
		"The agent that runs it: `opencode`, `vibe`, `goose` or `claude`. Left out on writing, the stored one stays while the model is unchanged, else the computer's default of this moment is stored. Kept only by a computer whose `capabilities.agents` is true."
	);

const profiles = z.object({
	defaultProfile: z.string().nullable(),
	profiles: z.array(
		z.object({ name: z.string(), modelId: z.string(), engine: z.string().optional() })
	),
});

export const getAgentProfilesEndpoint = defineEndpoint({
	...common,
	name: "getAgentProfiles",
	method: "GET",
	path: "/api/v3/agents/profiles",
	summary: "The delegate profiles kept on a computer: a name, a model and an agent each.",
	query: z.object({ computerId }),
	errors: COMPUTER_CALL_ERRORS,
	response: profiles,
});

export const setAgentProfilesEndpoint = defineEndpoint({
	...common,
	name: "setAgentProfiles",
	method: "PUT",
	path: "/api/v3/agents/profiles",
	summary:
		"Replace a computer's delegate profiles. After `computer_did_not_answer`, read them to see which are there.",
	body: z.object({
		computerId,
		defaultProfile: z.string().max(64).nullable(),
		profiles: z
			.array(
				z.object({
					name: z.string().max(64),
					modelId: z.string().min(1).max(256),
					engine: profileEngine,
				})
			)
			.max(MAX_DELEGATE_PROFILES),
	}),
	errors: COMPUTER_CALL_ERRORS,
	response: profiles,
});

// -- the agents a computer has -------------------------------------------------------------------

const installedAgents = z.object({
	items: z.array(
		z
			.object({
				engine: z.string().describe("`opencode`, `vibe`, `goose` or `claude`."),
				name: z.string(),
				engineId: z.string().optional().describe("Its id in `GET /agents/engines`, when it runs."),
				version: z.string().optional(),
				default: z.boolean().describe("A session that names no engine runs on it."),
				state: openEnum(["ready", "starting", "failed"]),
				detail: z.string().optional().describe("One sentence for the user."),
				skill: z.boolean().describe("The delegation skill is in place for it."),
				setup: openEnum(["cerea", "own"])
					.optional()
					.describe(
						"Whose settings it runs with: Cerea's, or the user's own. Absent from an older galopin."
					),
				canChangeSetup: z
					.boolean()
					.optional()
					.describe("`PUT /agents/installed/setup` can move it."),
				tools: openEnum(["installed", "missing", "conflict"])
					.optional()
					.describe(
						"Cerea's tools in the agent's own settings, for the agent started in a terminal. `conflict`: an entry of that name is not ours. Absent: they cannot be offered."
					),
			})
			.meta({ id: "InstalledAgent" })
	),
});

export const listInstalledAgentsEndpoint = defineEndpoint({
	...common,
	name: "listInstalledAgents",
	method: "GET",
	path: "/api/v3/agents/installed",
	summary:
		"The agents found on a computer, running or not. `not_supported_by_computer` unless its `capabilities.agents` is true.",
	query: z.object({ computerId }),
	errors: COMPUTER_CALL_ERRORS,
	response: installedAgents,
});

export const setDefaultAgentEndpoint = defineEndpoint({
	...common,
	name: "setDefaultAgent",
	method: "PUT",
	path: "/api/v3/agents/installed",
	summary:
		"Make an agent the computer's default. It must be ready. The computer connects again to report it, so it is offline for a moment.",
	body: z.object({ computerId, engine: z.string().min(1).max(32) }),
	errors: COMPUTER_CALL_ERRORS,
	response: installedAgents,
});

export const setAgentSetupEndpoint = defineEndpoint({
	...common,
	name: "setAgentSetup",
	method: "PUT",
	path: "/api/v3/agents/installed/setup",
	summary:
		"Makes an agent run with Cerea's settings or the user's own, where its `canChangeSetup` is true. The agent restarts: its `state` is `starting` meanwhile. `conflict` while one of its sessions is working.",
	body: z.object({
		computerId,
		engine: z.string().min(1).max(32),
		setup: z.enum(["cerea", "own"]),
	}),
	errors: COMPUTER_CALL_ERRORS,
	response: installedAgents,
});

export const setAgentToolsEndpoint = defineEndpoint({
	...common,
	name: "setAgentTools",
	method: "PUT",
	path: "/api/v3/agents/installed/tools",
	summary:
		"Adds Cerea's tools to an agent's own settings on the computer, or removes them, where its `tools` says `missing` or `installed`.",
	body: z.object({ computerId, engine: z.string().min(1).max(32), install: z.boolean() }),
	errors: COMPUTER_CALL_ERRORS,
	response: installedAgents,
});

export const agentSettingsEndpoints: readonly Endpoint[] = [
	listInstalledAgentsEndpoint,
	setDefaultAgentEndpoint,
	setAgentSetupEndpoint,
	setAgentToolsEndpoint,
	getAgentConnectorsEndpoint,
	updateAgentConnectorsEndpoint,
	getSessionConnectorsEndpoint,
	setSessionConnectorsEndpoint,
	getAutoApprovalEndpoint,
	updateAutoApprovalEndpoint,
	getAutoApprovalStatusEndpoint,
	testAutoApprovalEndpoint,
	listReviewLogEndpoint,
	getAgentProfilesEndpoint,
	setAgentProfilesEndpoint,
];
