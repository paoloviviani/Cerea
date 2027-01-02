/** Agent sessions, what they changed and their engines (`/api/v3/agents`). */
import { z } from "zod";
import {
	agentsChanges,
	agentsCommand,
	agentsCreate,
	agentsDequeue,
	agentsEffort,
	agentsHandoff,
	agentsMessages,
	agentsMode,
	agentsModel,
	agentsName,
	agentsRevert,
	MAX_USAGE_AGO_MS,
	reviewMarkSchema,
} from "#lib/codeContract.ts";
import { codeId, computerId, COMPUTER_CALL_ERRORS, COMPUTER_ERRORS } from "./agentCommon.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";
import { MAX_OPEN_UPLOADS, MAX_WEB_FILES } from "./uploads.ts";

const agentId = codeId.max(200).describe("The session, from `GET /agents`.");
/** The id a message is sent with: the sender's own, echoed by the computer. */
const messageId = codeId.max(128);
const workspaceId = codeId.max(200);

const ofComputer = { computerId };
const ofAgent = { computerId, agentId };

const offlineCheck =
	"After `computer_did_not_answer` it is not known whether this happened: look before trying again.";

const common = { area: "agents", access: "user", recentSignIn: true } as const;

// -- shapes -------------------------------------------------------------------------------------

export const agentSchema = z
	.object({
		id: z.string(),
		workspaceId: z.string(),
		engineId: z.string().describe("From `GET /agents/engines`."),
		title: z.string(),
		state: openEnum(
			["idle", "running", "waiting_approval", "error"],
			"Of this session alone. `waiting_approval`: it asks for an approval. A sub-agent's work and asks, and open questions, are not counted here: see `treeState`."
		),
		treeState: openEnum(
			["running", "waiting_approval", "error"],
			"Of a top session and its sub-agents together, as the `agent` events of `GET /events` have it, open questions included. Absent when there is nothing to show, on a sub-agent, and while the computer has not said."
		).optional(),
		createdAt: z.string().describe("ISO 8601."),
		updatedAt: z.string().describe("ISO 8601."),
		modeId: z.string().nullable().describe("Null until the computer has said."),
		modelId: z.string().nullable().describe("Null until the computer has said."),
		effort: z.string().nullable().describe("Thinking effort; null is the model's default."),
		permissions: openEnum(
			["deny", "ask", "auto", "allow"],
			"How approvals work. `deny` is Plan. A sub-agent shows its root's."
		)
			.optional()
			.describe("Absent on a computer that has no such setting."),
		staleDeny: z
			.boolean()
			.describe(
				"An old deny is stuck in the session: sub-agents started from it are refused their first turn."
			),
		stalePolicy: z
			.boolean()
			.describe("A deny is stored in the session that the computer no longer imposes."),
		stopped: z.boolean().describe("A sub-agent whose work a stop cut short."),
		parentId: z.string().optional().describe("Set on a sub-agent: the session that started it."),
		rootId: z.string().optional().describe("The top session of a sub-agent's tree."),
		subagents: z
			.object({
				total: z.number().int(),
				running: z.number().int(),
				waiting: z.number().int().describe("Those waiting for an approval."),
			})
			.meta({ id: "AgentSubagentCounts" })
			.optional(),
		background: z
			.object({
				running: z.number().int().describe("Commands the session waits for."),
				persistent: z.number().int().describe("Commands left running on purpose."),
			})
			.meta({ id: "AgentBackgroundCounts" })
			.optional()
			.describe(
				"Commands the session left running in the background. Absent when there are none, and from a computer that does not report them. `state` is the turn's own."
			),
		startedBy: z
			.object({
				agentId: z.string(),
				title: z.string().describe("Its title at that moment."),
				computerId: z.string().optional().describe("Set when it is on another computer."),
				computer: z.string().optional().describe("That computer's name."),
			})
			.meta({ id: "AgentStarter" })
			.optional()
			.describe("The session that started this one, when an agent did."),
	})
	.meta({ id: "Agent" });

export type AgentItem = z.output<typeof agentSchema>;

const agentCommandSchema = z
	.object({
		name: z.string(),
		description: z.string().optional(),
		source: openEnum(["command", "mcp", "skill"]),
		origin: openEnum(["builtin", "machine", "project"], "`project`: from the folder's repository.")
			.optional()
			.describe("Absent when the engine cannot say."),
		hints: z.array(z.string()).describe("What the arguments are for."),
		modeId: z.string().optional().describe("The mode the command runs in, when it names one."),
		modelId: z.string().optional().describe("The model it runs with, when it names one."),
		subtask: z.boolean().describe("It runs as a sub-agent."),
		shell: z
			.boolean()
			.optional()
			.describe("Whether it runs shell commands; absent when that is not known."),
		shellSnippets: z.array(z.string()).describe("The shell commands it runs."),
		fileRefs: z.array(z.string()).describe("The files it reads."),
		templateHash: z
			.string()
			.optional()
			.describe("Send it back with the run, to refuse a command that changed meanwhile."),
	})
	.meta({ id: "AgentCommand" });

export type AgentCommandItem = z.output<typeof agentCommandSchema>;

const agentEngineSchema = z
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
	})
	.meta({ id: "AgentEngine" });

const agentModelSchema = z
	.object({
		id: z.string(),
		label: z.string(),
		isDefault: z.boolean(),
		images: z.boolean().describe("A prompt to it may carry pictures."),
		efforts: z.array(z.string()).describe("Thinking efforts, low to high; empty when none."),
	})
	.meta({ id: "AgentEngineModel" });

export type AgentModelItem = z.output<typeof agentModelSchema>;

const agentModeSchema = z
	.object({ id: z.string(), label: z.string(), description: z.string().optional() })
	.meta({ id: "AgentEngineMode" });

export type AgentModeItem = z.output<typeof agentModeSchema>;

const fileChangeSchema = z
	.object({
		path: z.string().describe("Relative to the workspace."),
		status: openEnum(["added", "modified", "deleted"]).optional(),
		oldText: z.string().describe("The whole text before; empty for a new file."),
		newText: z.string().describe("The whole text after; empty for a deleted one."),
		binary: z.boolean().describe("The texts are a note, not the file."),
		large: z.boolean().describe("Over 256 KiB: the texts are a note, not the file."),
		redacted: z.boolean().describe("A protected file, never read: the texts are a note."),
	})
	.meta({ id: "AgentFileChange" });

export type AgentFileChangeItem = z.output<typeof fileChangeSchema>;

const changesSchema = z
	.object({
		source: openEnum(
			["git", "events", "uncommitted"],
			"Where the list comes from: snapshots around the turn, the engine's own record of its edits, or the folder's uncommitted changes."
		),
		scope: openEnum(
			["turn", "session", "workspace"],
			"What the list covers. It can be wider than asked: `workspace` when the computer does not know the turn."
		),
		running: z.boolean().describe("The turn is still going: these are the changes so far."),
		since: z.string().optional().describe("ISO 8601: when the compared snapshot was taken."),
		truncated: z.boolean().describe("Not all files are listed."),
		computerOutdated: z
			.boolean()
			.describe(
				"galopin is too old to say what a turn changed: the list is the uncommitted changes."
			),
		files: z.array(fileChangeSchema),
	})
	.meta({ id: "AgentChanges" });

export type AgentChangesItem = z.output<typeof changesSchema>;

const reviewMarkItemSchema = z
	.object({
		path: z.string(),
		pair: z
			.string()
			.describe("Which two texts were reviewed; ignore the mark when they differ now."),
		kept: z.boolean(),
		deleted: z.boolean(),
		keptHunks: z.array(z.string()),
		reverted: z.array(z.string()),
	})
	.meta({ id: "AgentReviewMark" });

export type AgentReviewMarkItem = z.output<typeof reviewMarkItemSchema>;

const usageTotalsSchema = z
	.object({
		requests: z.number().int(),
		promptTokens: z.number().int(),
		completionTokens: z.number().int(),
		cachedPromptTokens: z.number().int(),
		cost: z.string().describe("A decimal number, in `currency`."),
	})
	.meta({ id: "AgentUsageTotals" });

export type AgentUsageTotalsItem = z.output<typeof usageTotalsSchema>;

// -- sessions -----------------------------------------------------------------------------------

export const listAgentsEndpoint = defineEndpoint({
	...common,
	name: "listAgents",
	method: "GET",
	path: "/api/v3/agents",
	summary:
		"The sessions of a computer, or of one folder with `workspaceId`, sub-agents included, in id order. The computer is asked for every page. When `complete` is false an engine did not answer or cannot list its sessions: a session missing from the pages is not known to be gone, so keep what you have of it.",
	query: z.object({
		...ofComputer,
		workspaceId: workspaceId.optional(),
		...pageQuery(100, 500),
	}),
	errors: [...COMPUTER_CALL_ERRORS, "invalid_cursor"],
	response: pageOf(agentSchema).extend({ complete: z.boolean() }),
});

export const getAgentEndpoint = defineEndpoint({
	...common,
	name: "getAgent",
	method: "GET",
	path: "/api/v3/agents/detail",
	summary:
		"One session, with its folder. Only `not_found` says it is gone: after `upstream_error` it may still be there.",
	query: z.object(ofAgent),
	errors: COMPUTER_CALL_ERRORS,
	response: z.object({
		agent: agentSchema,
		cwd: z.string().optional().describe("Its folder; absent when it could not be looked up."),
		enrollmentExpired: z.boolean().describe("The computer must be enrolled again."),
	}),
});

export const startAgentEndpoint = defineEndpoint({
	...common,
	name: "startAgent",
	method: "POST",
	path: "/api/v3/agents",
	summary:
		"Starts a session in a folder. It does nothing until a message is sent. After `computer_did_not_answer` it is not known whether it was started: list the folder's sessions and look for a new one with your title before trying again, as a repeat starts a second one.",
	status: 201,
	body: z.object({
		...ofComputer,
		workspaceId: agentsCreate.body.shape.workspaceId,
		engineId: agentsCreate.body.shape.provider.describe(
			"From `GET /agents/engines`. Left out, the computer's default agent runs."
		),
		modeId: agentsCreate.body.shape.modeId.describe(
			"From `GET /agents/engines/modes`. Left out, the session starts in `plan`."
		),
		modelId: agentsCreate.body.shape.modelId.describe("From `GET /agents/engines/models`."),
		title: agentsCreate.body.shape.title,
	}),
	errors: COMPUTER_CALL_ERRORS,
	response: z.object({ agent: agentSchema }),
});

export const UPDATE_FIELDS = ["name", "mode", "model", "effort", "permissions"] as const;

export const updateAgentEndpoint = defineEndpoint({
	...common,
	name: "updateAgent",
	method: "PATCH",
	path: "/api/v3/agents",
	summary:
		"Changes one setting of a session. Send exactly one of `name`, `mode`, `model`, `effort` and `permissions`, none or several are `invalid_request`: each is a separate call to the computer, and two could half succeed. Read the session again to see the result.",
	status: 204,
	body: z.object({
		...ofAgent,
		name: agentsName.body.shape.name.optional(),
		mode: agentsMode.body.shape.modeId.optional().describe("A mode id of the engine."),
		model: agentsModel.body.shape.modelId.unwrap().optional().describe("A model id of the engine."),
		effort: agentsEffort.body.shape.effort
			.optional()
			.describe("One of the model's efforts; null for its default."),
		permissions: z
			.enum(["deny", "ask", "auto", "allow"])
			.optional()
			.describe(
				"`deny` (Plan) changes nothing on the computer, `ask` asks before acting, `auto` follows the user's auto-approval settings, `allow` asks nothing. It applies at once, a running turn included. A sub-agent follows its root: `invalid_request`."
			),
	}),
	errors: COMPUTER_CALL_ERRORS,
	response: z.undefined(),
});

export const deleteAgentEndpoint = defineEndpoint({
	...common,
	name: "deleteAgent",
	method: "DELETE",
	path: "/api/v3/agents",
	summary:
		"Deletes a session for good: its transcript on the computer and what Cerea keeps for it. Files in the folder stay. 204 only when the computer confirmed it, or no longer had the session. On any error it is not known to be deleted: keep it and look again.",
	status: 204,
	query: z.object(ofAgent),
	errors: COMPUTER_CALL_ERRORS,
	response: z.undefined(),
});

const agentConversationSchema = z
	.object({
		computerId: z.string(),
		agentId: z.string(),
		conversationId: z.string().describe("Empty for a `detached` entry."),
		archived: z
			.boolean()
			.optional()
			.describe("The conversation is archived. Only with `includeArchived`."),
		detached: z
			.boolean()
			.optional()
			.describe(
				"The user kept the session as its own: it belongs to no conversation, also not to that of a session above it. Only with `includeDetached`."
			),
	})
	.meta({ id: "AgentConversation" });

export type AgentConversationItem = z.output<typeof agentConversationSchema>;

export const listAgentConversationsEndpoint = defineEndpoint({
	...common,
	name: "listAgentConversations",
	method: "GET",
	path: "/api/v3/agents/conversations",
	summary:
		"Which of the user's conversations started each session, on all computers at once; computers need not be online. A conversation that only sent a session a message has no entry for it. A session with no entry belongs to the conversation of the nearest session above it that has one: go up by `parentId`, else by `startedBy` when it is on the same computer (no `computerId`), and stop with none at a `detached` entry. Entries of deleted conversations are left out, and those of archived ones unless asked for. The entry is written once the conversation has sent its prompt, so a session that has just appeared may not have it yet. It stays as long as the conversation does. In the order of `computerId` and `agentId`.",
	query: z.object({
		...pageQuery(100, 500),
		includeArchived: z.enum(["true", "false"]).optional(),
		includeDetached: z.enum(["true", "false"]).optional(),
	}),
	errors: ["not_found", "invalid_cursor"],
	response: pageOf(agentConversationSchema),
});

export const detachAgentEndpoint = defineEndpoint({
	...common,
	name: "detachAgent",
	method: "DELETE",
	path: "/api/v3/agents/conversations",
	summary:
		"Keeps a session as its own: it no longer belongs to the conversation that started it, is not deleted with it, and never belongs to one again. For a session that belongs to a conversation only through the one that started it, this one alone. The session and what it did are untouched. `not_found` when it belongs to none. A session with an entry of its own works with its computer offline; one that belongs through another needs it online (`computer_offline`).",
	status: 204,
	query: z.object(ofAgent),
	errors: COMPUTER_CALL_ERRORS,
	response: z.undefined(),
});

const startedAgentSchema = z
	.object({
		computerId: z.string(),
		computer: z.string().describe("The computer's name."),
		agentId: z.string(),
		title: z.string(),
		workspace: z.string().optional().describe("Its folder's name, when known."),
		conversationId: z.string().describe("The asked conversation that owns it."),
		projectId: z.string().optional().describe("That conversation's project, when it is in one."),
		state: openEnum(
			["idle", "running", "waiting_approval", "error"],
			"As `Agent.state`, sub-agents and background commands counted. Absent when the computer did not say."
		).optional(),
		computerOffline: z
			.boolean()
			.describe(
				"Its computer is offline or did not answer: with `agents=delete` it is deleted when the computer is back."
			),
		usedByAnotherConversation: z
			.boolean()
			.describe(
				"A conversation that was not asked about also sent it a message. For information: it is deleted like the others."
			),
	})
	.meta({ id: "StartedAgent" });

export type StartedAgentItem = z.output<typeof startedAgentSchema>;

const OBJECT_ID = "[0-9a-fA-F]{24}";

export const listStartedAgentsEndpoint = defineEndpoint({
	...common,
	name: "listStartedAgents",
	method: "GET",
	path: "/api/v3/agents/started",
	summary:
		"The sessions that some of the user's conversations own (they started them), sessions those started on the same computer included, to ask about them before the conversations are deleted. Send exactly one of `conversationIds`, `projectIds` (the user's own conversations in those projects) and `all` (every conversation of the user's). Archived conversations count; ids that are not the user's are ignored. Sub-agents are not listed. A session its computer no longer has, and one of a removed computer, is left out. Delete them with the conversations (`agents=delete` there). Not paged.",
	query: z
		.object({
			conversationIds: z
				.string()
				.regex(new RegExp(`^${OBJECT_ID}(,${OBJECT_ID}){0,99}$`))
				.optional()
				.describe("Up to 100 conversation ids, separated by commas."),
			projectIds: z
				.string()
				.regex(new RegExp(`^${OBJECT_ID}(,${OBJECT_ID}){0,99}$`))
				.optional()
				.describe("Up to 100 project ids, separated by commas."),
			all: z.enum(["true"]).optional(),
		})
		.refine(
			(query) =>
				[query.conversationIds, query.projectIds, query.all].filter((v) => v !== undefined)
					.length === 1
		),
	errors: ["not_found"],
	response: z.object({ items: z.array(startedAgentSchema) }),
});

// -- messages and turns -------------------------------------------------------------------------

const PASTED =
	"`true` when any of the text was pasted or quoted: the approval model of Auto mode then does not count requests in it. `false` only when your app watched the input and nothing was. Leave it out when you do not track it: a message of more than one line is then taken as possibly pasted.";

const FORCE =
	"`true` sends although the session may be open in a terminal: only after the user chose to, on an `open_elsewhere` whose `details.force` is true.";

export const sendAgentMessageEndpoint = defineEndpoint({
	...common,
	name: "sendAgentMessage",
	method: "POST",
	path: "/api/v3/agents/messages",
	summary:
		"Sends a message, or runs a slash command. Give `text` or `command`; `text` may be left out when `uploads` has files. 202: the computer took it, and the turn is followed separately. Choose a `messageId` and keep it: the user message in the transcript carries it, as does a message still queued. After `computer_did_not_answer` it is not known whether it arrived: look for your `messageId` in the session before sending again. The same id again does not make a repeat safe on every engine. Files are uploaded to `/uploads` first and are used by the message that takes them; a send that fails leaves them to be sent again. A file a privacy rule withholds reaches the agent as a notice only. A session that is not there is `not_found` before any file is read.",
	status: 202,
	body: z.object({
		...ofAgent,
		text: agentsMessages.body.shape.text.optional(),
		command: z
			.object({
				name: agentsCommand.body.shape.name,
				arguments: agentsCommand.body.shape.arguments,
				templateHash: agentsCommand.body.shape.templateHash.describe(
					"From `GET /agents/commands`: `conflict` when the command changed since."
				),
			})
			.optional(),
		messageId: messageId.optional().describe("Your id for this message; made for you when absent."),
		pasted: agentsMessages.body.shape.pasted.describe(PASTED),
		uploads: z
			.array(z.string())
			.max(MAX_WEB_FILES)
			.meta({ maxItems: MAX_OPEN_UPLOADS })
			.optional()
			.describe("Ids from `/uploads`."),
		force: z.boolean().optional().describe(FORCE),
	}),
	errors: [
		...COMPUTER_CALL_ERRORS,
		"open_elsewhere",
		"file_too_large",
		"unsupported_file_type",
		"file_withheld",
		"gone",
		"unavailable",
	],
	response: z.object({ messageId: z.string() }),
});

export const withdrawAgentMessageEndpoint = defineEndpoint({
	...common,
	name: "withdrawAgentMessage",
	method: "DELETE",
	path: "/api/v3/agents/messages",
	summary:
		"Withdraws a message still waiting for the running turn to end. `not_found` once it has been sent.",
	status: 204,
	query: z.object({ ...ofAgent, messageId: agentsDequeue.body.shape.id }),
	errors: COMPUTER_CALL_ERRORS,
	response: z.undefined(),
});

export const stopAgentEndpoint = defineEndpoint({
	...common,
	name: "stopAgent",
	method: "POST",
	path: "/api/v3/agents/stop",
	summary: "Stops the running turn. Queued messages are dropped by engines that queue.",
	status: 204,
	body: z.object(ofAgent),
	errors: COMPUTER_CALL_ERRORS,
	response: z.undefined(),
});

export const compactAgentEndpoint = defineEndpoint({
	...common,
	name: "compactAgent",
	method: "POST",
	path: "/api/v3/agents/compact",
	summary: `Shortens the session's context. \`not_supported_by_computer\` when the engine cannot. ${offlineCheck}`,
	status: 204,
	body: z.object({ ...ofAgent, force: z.boolean().optional().describe(FORCE) }),
	errors: [...COMPUTER_CALL_ERRORS, "open_elsewhere"],
	response: z.undefined(),
});

export const revertAgentEndpoint = defineEndpoint({
	...common,
	name: "revertAgent",
	method: "POST",
	path: "/api/v3/agents/revert",
	summary: `Takes a session back to just before one of its user messages, restoring files where the engine can. A null \`messageId\` undoes that, until the next message is sent. \`invalid_request\` during a turn, \`not_supported_by_computer\` when the engine cannot. ${offlineCheck}`,
	status: 204,
	body: z.object({ ...ofAgent, messageId: agentsRevert.body.shape.messageId.nullable() }),
	errors: COMPUTER_CALL_ERRORS,
	response: z.undefined(),
});

export const previewRevertAgentEndpoint = defineEndpoint({
	...common,
	name: "previewRevertAgent",
	method: "POST",
	path: "/api/v3/agents/revert/preview",
	summary: `The files a revert to before that user message would restore, as paths in the workspace. Changes nothing. \`invalid_request\` during a turn, \`upstream_error\` when the revert would restore files outside the workspace (the detail says so), \`not_supported_by_computer\` when the engine cannot tell.`,
	body: z.object({ ...ofAgent, messageId: agentsRevert.body.shape.messageId }),
	errors: COMPUTER_CALL_ERRORS,
	response: z.object({ files: z.array(z.string()) }),
});

export const handOffAgentEndpoint = defineEndpoint({
	...common,
	name: "handOffAgent",
	method: "POST",
	path: "/api/v3/agents/handoff",
	summary:
		"Starts a new session from this one, here or on another of the user's computers, and sends it `prompt`. Its title is the old one with `Fork: ` before it. It takes the old one's mode unless `modeId` says otherwise. Without `native`, its model, thinking effort and permissions are not carried over, and the conversation only with `carry`; the exception is a session whose permissions are `deny` on an engine other than opencode, which gives one on `deny` when the mode is kept. After `computer_did_not_answer`, or a failure after the session was made, look for such a session on the target computer before trying again.",
	status: 201,
	body: z.object({
		...ofAgent,
		prompt: agentsHandoff.body.shape.prompt,
		targetComputerId: computerId.optional().describe("Another computer; the same one when absent."),
		workspaceId: agentsHandoff.body.shape.workspaceId.describe(
			"The new session's folder; the source's when absent."
		),
		modeId: agentsHandoff.body.shape.modeId.describe("The source's when absent."),
		modelId: agentsHandoff.body.shape.modelId.describe("The computer's default when absent."),
		carry: agentsHandoff.body.shape.carry.describe(
			"Send the conversation so far along, as a file."
		),
		uptoMessageId: agentsHandoff.body.shape.uptoMessageId.describe(
			"Carry it only up to and including this message's turn."
		),
		native: agentsHandoff.body.shape.native.describe(
			"Copy the session itself instead, where the engine can and computer and folder stay the same."
		),
		pasted: agentsHandoff.body.shape.pasted.describe(PASTED),
	}),
	errors: COMPUTER_CALL_ERRORS,
	response: z.object({ computerId: z.string(), agent: agentSchema }),
});

export const listAgentCommandsEndpoint = defineEndpoint({
	...common,
	name: "listAgentCommands",
	method: "GET",
	path: "/api/v3/agents/commands",
	summary:
		"The slash commands of a session's folder, all at once; of several with one name, the one that runs. `not_supported_by_computer` when the engine has none.",
	query: z.object(ofAgent),
	errors: COMPUTER_CALL_ERRORS,
	response: z.object({ items: z.array(agentCommandSchema) }),
});

export const getAgentUsageEndpoint = defineEndpoint({
	...common,
	name: "getAgentUsage",
	method: "GET",
	path: "/api/v3/agents/usage",
	summary:
		"What the gateway metered for a session, sub-agents included, and for a turn when `sinceAgoMs` says how long ago it began. Durations, so that your clock need not agree with the server's. `available` is false when there are no figures. Computers need not be online.",
	query: z.object({
		...ofAgent,
		sinceAgoMs: z.coerce.number().min(0).max(MAX_USAGE_AGO_MS).optional(),
		untilAgoMs: z.coerce.number().min(0).max(MAX_USAGE_AGO_MS).optional(),
	}),
	errors: COMPUTER_ERRORS,
	response: z.object({
		available: z.boolean(),
		currency: z.string().optional(),
		session: usageTotalsSchema.optional(),
		window: usageTotalsSchema.optional().describe("The turn that was asked for."),
	}),
});

// -- engines ------------------------------------------------------------------------------------

export const listAgentEnginesEndpoint = defineEndpoint({
	...common,
	name: "listAgentEngines",
	method: "GET",
	path: "/api/v3/agents/engines",
	summary:
		"The engines of a computer. What each can do is in `GET /computers?include=agents`. Computers need not be online.",
	query: z.object(ofComputer),
	errors: COMPUTER_ERRORS,
	response: z.object({
		items: z.array(agentEngineSchema),
		enrollmentExpired: z.boolean().describe("The computer must be enrolled again."),
	}),
});

const engineQuery = {
	...ofComputer,
	engineId: z.string().min(1).max(200),
	workspaceId: workspaceId
		.optional()
		.describe("The folder, when known: some engines list its own choices."),
};

export const listAgentEngineModelsEndpoint = defineEndpoint({
	...common,
	name: "listAgentEngineModels",
	method: "GET",
	path: "/api/v3/agents/engines/models",
	summary: "The models a computer may drive with one of its engines, all at once.",
	query: z.object({
		...engineQuery,
		refresh: z
			.enum(["true", "false"])
			.optional()
			.describe(
				"`true` reads the list again at its source first, without restarting the engine. Only where the computer's `capabilities.modelRefresh` is true. Without it a list older than a minute is read again too, but for a few seconds at most."
			),
	}),
	errors: COMPUTER_CALL_ERRORS,
	response: z.object({
		items: z.array(agentModelSchema),
		hidden: z
			.number()
			.int()
			.describe("How many are left out because the computer does not allow them."),
	}),
});

export const listAgentEngineModesEndpoint = defineEndpoint({
	...common,
	name: "listAgentEngineModes",
	method: "GET",
	path: "/api/v3/agents/engines/modes",
	summary: "The modes of one of a computer's engines, such as plan and build, all at once.",
	query: z.object(engineQuery),
	errors: COMPUTER_CALL_ERRORS,
	response: z.object({ items: z.array(agentModeSchema) }),
});

// -- changes and review -------------------------------------------------------------------------

export const getAgentChangesEndpoint = defineEndpoint({
	...common,
	name: "getAgentChanges",
	method: "GET",
	path: "/api/v3/agents/changes",
	summary:
		"The files a session changed. `scope` is `turn` (with the `messageId` of any message of it), `session`, or `uncommitted` (the folder's changes against its last commit). The answer says what it covers.",
	query: z.object({
		...ofAgent,
		scope: z.enum(["turn", "session", "uncommitted"]),
		messageId: agentsChanges.query.shape.messageId.describe("For `turn` only, and required there."),
	}),
	errors: COMPUTER_CALL_ERRORS,
	response: changesSchema,
});

const turn = reviewMarkSchema.shape.turn.describe(
	"The reviewed turn's message id, or `session` for the whole session."
);

export const listAgentReviewMarksEndpoint = defineEndpoint({
	...common,
	name: "listAgentReviewMarks",
	method: "GET",
	path: "/api/v3/agents/review-marks",
	summary:
		"The user's Keep and Revert marks of one turn's changed files. They are kept by Cerea, so the computer need not be online.",
	query: z.object({ ...ofAgent, turn, ...pageQuery(200, 500) }),
	errors: [...COMPUTER_ERRORS, "invalid_cursor"],
	response: pageOf(reviewMarkItemSchema),
});

export const saveAgentReviewMarkEndpoint = defineEndpoint({
	...common,
	name: "saveAgentReviewMark",
	method: "PUT",
	path: "/api/v3/agents/review-marks",
	summary:
		"Saves one file's marks, replacing what was saved for it. It changes no file. `limit_reached` when the session already holds as many as it may.",
	status: 204,
	body: z.object({
		...ofAgent,
		turn,
		path: reviewMarkSchema.shape.path,
		pair: reviewMarkSchema.shape.pair,
		kept: reviewMarkSchema.shape.kept,
		deleted: reviewMarkSchema.shape.deleted,
		keptHunks: reviewMarkSchema.shape.keptHunks,
		reverted: reviewMarkSchema.shape.reverted,
	}),
	errors: [...COMPUTER_ERRORS, "limit_reached"],
	response: z.undefined(),
});

export const agentSessionEndpoints: readonly Endpoint[] = [
	listAgentsEndpoint,
	getAgentEndpoint,
	startAgentEndpoint,
	updateAgentEndpoint,
	deleteAgentEndpoint,
	sendAgentMessageEndpoint,
	withdrawAgentMessageEndpoint,
	stopAgentEndpoint,
	compactAgentEndpoint,
	revertAgentEndpoint,
	previewRevertAgentEndpoint,
	handOffAgentEndpoint,
	listAgentConversationsEndpoint,
	detachAgentEndpoint,
	listStartedAgentsEndpoint,
	listAgentCommandsEndpoint,
	getAgentUsageEndpoint,
	listAgentEnginesEndpoint,
	listAgentEngineModelsEndpoint,
	listAgentEngineModesEndpoint,
	getAgentChangesEndpoint,
	listAgentReviewMarksEndpoint,
	saveAgentReviewMarkEndpoint,
];
