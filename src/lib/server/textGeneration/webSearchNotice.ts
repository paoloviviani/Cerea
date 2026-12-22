import { collections } from "#lib/server/database.ts";
import { resolveWebSearchFor } from "#lib/server/webSearch/config.ts";
import { resolveWebSearchEnabled } from "#lib/server/webSearchDefaults.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { TextGenerationContext } from "./types";
import { findSettings } from "#lib/server/settingsStore.ts";

/** Web search is on for the user and a backend is granted, but the model cannot call tools. */
export const WEB_SEARCH_NEEDS_TOOLS_LINE =
	"Web search is on, but this model cannot use tools, so it cannot search. Pick a model that supports tools.";

/** A backend is granted, search is off for this user, and the model could use it if they switched it on. */
export const WEB_SEARCH_OFF_LINE =
	'Web search is turned off in this user\'s settings. If the user needs current information from the web, tell them they can turn on "Use web search when available" in Settings instead of saying you have no web access.';

/**
 * The one line that explains web search to the model when it would otherwise be
 * confused about it. Pure: the caller resolves the three facts.
 */
export function webSearchNoticeLine(input: {
	/** Whether search is on for this user (their setting, then the project default). */
	enabled: boolean;
	/** Whether the caller has at least one search backend granted. */
	granted: boolean;
	/** Whether the model calls tools this turn. */
	toolsEnabled: boolean;
}): string | undefined {
	if (!input.granted) return undefined;
	if (input.enabled && !input.toolsEnabled) return WEB_SEARCH_NEEDS_TOOLS_LINE;
	if (!input.enabled && input.toolsEnabled) return WEB_SEARCH_OFF_LINE;
	return undefined;
}

/**
 * Resolves the facts for a turn and returns the line, or undefined. Never
 * throws: a failed read is a turn without the hint, not a failed turn.
 */
export async function webSearchNoticeFor(
	ctx: Pick<TextGenerationContext, "model" | "forceTools" | "locals">,
	conv: Pick<Conversation, "webSearch" | "projectId">
): Promise<string | undefined> {
	try {
		if (ctx.locals?.scheduledRun) return undefined;
		const toolsEnabled = Boolean(ctx.forceTools ?? ctx.model.supportsTools);
		const { granted } = await resolveWebSearchFor(ctx.locals?.token);
		if (granted.length === 0) return undefined;
		const user = ctx.locals?.user;
		const sessionId = ctx.locals?.sessionId;
		const settings = user
			? await findSettings({ userId: user._id })
			: sessionId
				? await findSettings({ sessionId })
				: null;
		const project = conv.projectId
			? await collections.projects.findOne({ _id: conv.projectId })
			: null;
		const enabled = resolveWebSearchEnabled({
			projectDefault:
				typeof project?.defaultWebSearch === "boolean" ? project.defaultWebSearch : undefined,
			settingsEnabled: settings?.webSearchEnabled,
		});
		return webSearchNoticeLine({ enabled, granted: true, toolsEnabled });
	} catch {
		return undefined;
	}
}
