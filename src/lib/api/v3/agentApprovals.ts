/**
 * What agents wait to be allowed (`/api/v3/agents/approvals`), and the rules they were given
 * (`/api/v3/agents/rules`). An answer here runs commands on the user's computer.
 */
import { z } from "zod";
import { answerValue, approvalCardShape } from "./approvals.ts";
import { codeId, computerId, COMPUTER_CALL_ERRORS } from "./agentCommon.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { webOnly } from "./replyEvents.ts";
import { openEnum } from "./schema.ts";

const agentId = codeId.max(200).describe("The session, from `GET /agents`.");
const askId = codeId.max(200);

const common = { area: "agents", access: "user", recentSignIn: true } as const;

export const agentApprovalSchema = z
	.object({
		id: z.string().describe("Unique only within its session: name it with `agentId`."),
		computerId: z.string(),
		agentId: z.string().describe("The session that asks, a sub-agent's included."),
		rootAgentId: z.string().describe("The top session of `agentId`'s tree."),
		workspaceId: z.string(),
		agentTitle: z.string().describe("The title of the session that asks."),
		kind: openEnum(["tool", "question"]),
		...approvalCardShape,
		alwaysCovers: z
			.array(z.string())
			.optional()
			.describe(
				"Set when an `always` is offered: the most it may let through from now on in this session and its sub-agents (commands, files or patterns). Show it before the user chooses; the action's `help` says the same."
			),
		web: webOnly,
	})
	.meta({ id: "AgentApproval" });

export type AgentApprovalItem = z.output<typeof agentApprovalSchema>;

export const listAgentApprovalsEndpoint = defineEndpoint({
	...common,
	name: "listAgentApprovals",
	method: "GET",
	path: "/api/v3/agents/approvals",
	summary:
		"What the sessions of one computer wait for the user to answer: tool approvals and questions. It asks the computer, so it can take a while or fail when the computer is offline. An ask an automatic reviewer is still deciding is not listed. When `complete` is false the computer could not list all its sessions: an ask missing from the pages is not known to be gone. Texts are in the user's language.",
	query: z.object({ computerId, ...pageQuery() }),
	errors: [...COMPUTER_CALL_ERRORS, "invalid_cursor"],
	response: pageOf(agentApprovalSchema).extend({ complete: z.boolean() }),
});

export const answerAgentApprovalEndpoint = defineEndpoint({
	...common,
	name: "answerAgentApproval",
	method: "POST",
	path: "/api/v3/agents/approvals",
	summary:
		"Answer one ask with one of its listed actions: send that action's `action` and `content` as they are. For a question's `accept`, add the answers to that `content`, one per field (`q0`, `q1`, …): a string, or a list of strings where the field takes several. The `content` of an `accept` ties the answer to what was shown. The ask is read from the computer again first: one that changed since it was listed, or an `accept` without its listed `content`, is `approval_changed` (show it again), one that no longer waits is `already_answered`, one that is not this session's is `not_found`. After `computer_did_not_answer` it is not known whether the answer arrived: read the list, and if the ask is still listed, answer it with the actions it lists now. A call to another computer may no longer offer to allow it: it can then only be declined.",
	body: z.object({
		computerId,
		agentId,
		id: askId,
		action: z.enum(["accept", "decline"]),
		content: z.record(z.string(), answerValue).optional(),
	}),
	status: 204,
	errors: [...COMPUTER_CALL_ERRORS, "already_answered", "approval_changed"],
	response: z.undefined(),
});

const rule = z
	.object({
		permission: z.string(),
		pattern: z.string(),
		action: openEnum(["allow", "deny", "ask"]),
		source: z.string().optional().describe("Whose the rule is; `ceiling` is the computer's cap."),
	})
	.meta({ id: "AgentPermissionRule" });

const exception = z
	.object({
		id: z.string(),
		permission: z.string(),
		patterns: z.array(z.string()).describe("What it lets through."),
		agentId: z.string().optional().describe("The top session it was given in."),
		removable: z.boolean().optional().describe("False: it cannot be withdrawn from here."),
		grantedAt: z.string().optional(),
	})
	.meta({ id: "AgentRuleException" });

export const agentRulesSchema = z
	.object({
		agent: z.string().optional().describe("The engine's agent whose rules these are."),
		permissions: openEnum(["deny", "ask", "allow"], "The session's setting. `deny` is Plan.")
			.optional()
			.describe("Auto reads as `ask` here: `GET /agents/detail` says it."),
		rules: z.array(rule).describe("In evaluation order: the last matching rule wins."),
		exceptions: z.array(exception).describe("What `always` left behind."),
		ceiling: z
			.record(z.string(), openEnum(["ask", "deny"]))
			.describe("The most each permission may ever be; an absent one is not capped."),
		coordination: z
			.array(z.string())
			.optional()
			.describe("What the session may do with other sessions without asking."),
		safeDirs: z
			.array(z.string())
			.optional()
			.describe("Folders outside the workspace the computer lets through."),
	})
	.meta({ id: "AgentRules" });

export const getAgentRulesEndpoint = defineEndpoint({
	...common,
	name: "getAgentRules",
	method: "GET",
	path: "/api/v3/agents/rules",
	summary: "The permission rules in force for a session, and the exceptions it holds.",
	query: z.object({ computerId, agentId }),
	errors: COMPUTER_CALL_ERRORS,
	response: agentRulesSchema,
});

export const removeAgentRuleEndpoint = defineEndpoint({
	...common,
	name: "removeAgentRule",
	method: "DELETE",
	path: "/api/v3/agents/rules",
	summary:
		"Forget one exception, so that it asks again. After `computer_did_not_answer`, read the rules to see whether it is gone.",
	query: z.object({ computerId, agentId, ruleId: codeId.max(200) }),
	status: 204,
	errors: COMPUTER_CALL_ERRORS,
	response: z.undefined(),
});

export const agentApprovalEndpoints: readonly Endpoint[] = [
	listAgentApprovalsEndpoint,
	answerAgentApprovalEndpoint,
	getAgentRulesEndpoint,
	removeAgentRuleEndpoint,
];
