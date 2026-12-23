/** Terminals on the user's computers (`/api/v3/terminals`). */
import { z } from "zod";
import { codeId, COMPUTER_CALL_ERRORS, COMPUTER_ERRORS, computerId } from "./agentCommon.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";
import { workspaceId } from "./workspaces.ts";

const terminalId = codeId.describe("The terminal, from `GET /terminals`.");

const terminal = z
	.object({
		id: z.string(),
		workspaceId: z.string(),
		name: z.string(),
		cwd: z.string().describe("The folder the shell started in."),
		shell: z.string(),
		cols: z.number().int(),
		rows: z.number().int(),
		createdAt: z.string(),
		state: openEnum(["running", "exited"]),
		exitCode: z.number().int().optional().describe("For an exited terminal."),
		signal: z.string().optional().describe("The signal that ended it, if one did."),
	})
	.meta({ id: "Terminal" });

export type TerminalItem = z.infer<typeof terminal>;

const name = z.string().trim().max(120);
const size = z.number().int().min(1).max(2000);

const RETRY =
	" After `computer_did_not_answer` it may have been done: list the terminals before trying again.";

const common = { area: "agents", access: "user", recentSignIn: true } as const;

export const listTerminalsEndpoint = defineEndpoint({
	...common,
	name: "listTerminals",
	method: "GET",
	path: "/api/v3/terminals",
	summary: "The terminals of a workspace, those that have just exited included.",
	errors: COMPUTER_CALL_ERRORS,
	query: z.object({ computerId, workspaceId, ...pageQuery(50, 100) }),
	response: pageOf(terminal),
});

export const openTerminalEndpoint = defineEndpoint({
	...common,
	name: "openTerminal",
	method: "POST",
	path: "/api/v3/terminals",
	summary:
		"Start a shell in a workspace, as the computer's owner. A computer holds a limited number of terminals: beyond it the answer is `invalid_request`." +
		RETRY,
	status: 201,
	errors: COMPUTER_CALL_ERRORS,
	body: z.object({
		computerId,
		workspaceId,
		cols: size,
		rows: size,
		cwd: z
			.string()
			.trim()
			.max(4096)
			.optional()
			.describe("A folder inside the workspace, relative to it."),
		name: name.optional(),
	}),
	response: terminal,
});

export const renameTerminalEndpoint = defineEndpoint({
	...common,
	name: "renameTerminal",
	method: "PATCH",
	path: "/api/v3/terminals",
	summary: "Rename a terminal." + RETRY,
	errors: COMPUTER_CALL_ERRORS,
	body: z.object({ computerId, terminalId, name: name.min(1) }),
	response: terminal,
});

export const closeTerminalEndpoint = defineEndpoint({
	...common,
	name: "closeTerminal",
	method: "DELETE",
	path: "/api/v3/terminals",
	summary:
		"End a terminal's shell. It is asked to stop, and killed after 5 seconds, or at once with `force`. A terminal that has exited is removed from the list." +
		RETRY,
	status: 204,
	errors: COMPUTER_CALL_ERRORS,
	query: z.object({
		computerId,
		terminalId,
		force: z
			.enum(["true", "false"])
			.transform((value) => value === "true")
			.optional(),
	}),
	response: z.undefined(),
});

export const createTerminalTicketEndpoint = defineEndpoint({
	...common,
	name: "createTerminalTicket",
	method: "POST",
	path: "/api/v3/terminals/ticket",
	summary:
		"A ticket to open one terminal's WebSocket, `/api/v3/terminals/connect?ticket=…`. It works once, for 30 seconds, and only for this sign-in: ask for a new one before every connection.",
	errors: [...COMPUTER_ERRORS, "refused_by_computer"],
	body: z.object({ computerId, terminalId }),
	response: z.object({ ticket: z.string(), expiresAt: z.string() }),
});

export const terminalEndpoints: readonly Endpoint[] = [
	listTerminalsEndpoint,
	openTerminalEndpoint,
	renameTerminalEndpoint,
	closeTerminalEndpoint,
	createTerminalTicketEndpoint,
];
