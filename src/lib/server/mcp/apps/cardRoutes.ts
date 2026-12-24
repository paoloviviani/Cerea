/**
 * What a card holding an MCP App page asks of the server, for the old routes and `/api/v3`. The
 * caller has checked that the conversation is the user's. The connector is always the one recorded
 * with a stored page, never one the client only names.
 */
import { ObjectId } from "mongodb";
import { z } from "zod";
import { authCondition } from "#lib/server/auth.ts";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { openAppPage, MCP_APP_FILE_TOOL } from "#lib/server/execution/deliverables.ts";
import { findSettings } from "#lib/server/settingsStore.ts";
import { appsAllowedFor } from "../appsPolicy";
import { DIAG_KINDS, reduceSource, reportAllowed, pruneReports } from "./diagReport";
import { callToolFromPage, type PageCallInput } from "./pageCall";

/** The stored page as a stream, while its connector may still show apps to this user. */
export async function openCardPage(
	conversationId: ObjectId,
	sha256: string,
	userId: ObjectId | undefined
) {
	const page = await openAppPage(conversationId, sha256);
	if (!page) return "missing" as const;
	if (!userId || !(await appsAllowedFor(page.connector, userId))) {
		page.stream.destroy();
		return "not_allowed" as const;
	}
	return page;
}

/** A page's tool call, or null when this chat holds no page of that connector. */
export async function callFromCard(
	locals: App.Locals,
	conversation: PageCallInput["conversation"],
	input: Pick<PageCallInput, "connector" | "tool" | "args" | "approval" | "signal">
) {
	const held = await collections.codeExecutionOutputs.findOne({
		conversationId: conversation._id,
		tool: MCP_APP_FILE_TOOL,
		appConnector: input.connector,
	});
	if (!held) return null;
	const settings = await findSettings(authCondition(locals));
	return callToolFromPage({ conversation, settings, userId: locals.user?._id, ...input });
}

export const pageReportSchema = z.object({
	connector: z.string().min(1).max(200),
	uri: z.string().max(300).startsWith("ui://"),
	errors: z
		.array(
			z.object({
				kind: z.enum(DIAG_KINDS),
				source: z.string().max(300).optional(),
			})
		)
		.min(1)
		.max(5),
});

/**
 * Log that a card's page failed: metadata only, rate limited per conversation and per user (an
 * excess is dropped without an error). False when this chat holds no such page.
 */
export async function reportPageErrors(
	conversationId: ObjectId,
	who: string,
	report: z.output<typeof pageReportSchema>
): Promise<boolean> {
	const held = await collections.codeExecutionOutputs.findOne({
		conversationId,
		tool: MCP_APP_FILE_TOOL,
		appConnector: report.connector,
		appUri: report.uri,
	});
	if (!held) return false;
	const now = Date.now();
	if (reportAllowed(`c|${conversationId.toString()}`, now) && reportAllowed(`u|${who}`, now)) {
		logger.warn(
			{
				connector: report.connector,
				uri: report.uri,
				count: report.errors.length,
				errors: report.errors.map((e) => ({ kind: e.kind, source: reduceSource(e.source) })),
			},
			"[mcp-app] the page reported errors"
		);
	}
	pruneReports(now);
	return true;
}
