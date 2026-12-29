import { rememberReadableAddresses } from "#lib/server/readableAddresses.ts";
import type { ObjectId } from "mongodb";
import type { Conversation } from "#lib/types/Conversation.ts";
import { artifactsModeForTurn, type ArtifactsMode } from "../artifacts";
import { createArtifactTool } from "./artifactTool";
import { askUserQuestionBuiltin } from "./askUserQuestion";
import { createGatewaySearchBuiltins, WEB_SEARCH_TOOL_NAME } from "./gatewaySearchTool";
import { createPlanTool } from "./planTool";
import { createDelegateTools, type DelegateModel } from "./delegateTool";
import { createBackgroundTaskTools } from "./backgroundTaskTools";
import { createHelpersTool } from "./helpersTool";
import { createWebFetchBuiltin } from "./webFetchTool";
import { createExecuteCodeBuiltin, EXECUTE_CODE_TOOL_NAME } from "./executeCodeTool";
import { executionBackend } from "#lib/server/codeExecution/backend.ts";
import { createScheduleTool } from "./scheduleTool";
import { createThisScheduleTool } from "./thisScheduleTool";
import { createAgentSessionBuiltins } from "./agentSessionTools";
import { createConvertDocumentBuiltin } from "./convertDocumentTool";
import { createDocumentBuiltins, type DocumentTurnState } from "./documentTools";
import { createLookDocBuiltins } from "./lookDocTool";
import { createDocExtractBuiltin, type DocExtractParams } from "./docExtractTool";
import { createTranscribeBuiltin, type TranscribeParams } from "./transcribeTool";
import { createViewImageBuiltin } from "./viewImageTool";
import { createGenerateImageBuiltin } from "./generateImageTool";
import type { PictureState } from "../mcp/pictureMessages";
import type { DocumentCapabilities } from "#lib/server/documents/client.ts";
import { createWebFetchStructuredBuiltin } from "./webFetchStructuredTool";
import { createMemoryBuiltins } from "./memoryTool";
import type { Project } from "#lib/types/Project.ts";
import { createKnowledgeFileBuiltins } from "./knowledgeFilesTool";
import { createPastChatsBuiltins } from "./pastChatsTool";
import { createKnowledgeSearchBuiltins } from "./knowledgeSearchTool";
import { createHelpSearchBuiltin } from "./helpSearchTool";
import type { KnowledgeScope } from "#lib/server/projects.ts";
import type { Caller } from "#lib/server/knowledge/service.ts";
import type { WriteTargets } from "#lib/server/knowledge/assistantFiles.ts";
import { WEB_FETCH_TOOL_NAME } from "./fetchUrlUtils";
import { rendererConfigured } from "#lib/server/fetching/index.ts";
import type { BuiltinTool } from "./types";
import { EXTERNAL_BUILTIN_TOOLS, withUntrustedSuffix } from "../untrusted";

export type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from "./types";
export { PLAN_TOOL_NAME } from "./planTool";
export { ARTIFACT_TOOL_NAME } from "./artifactTool";
export {
	REMEMBER_TOOL_NAME,
	FORGET_TOOL_NAME,
	REMEMBER_FOR_PROJECT_TOOL_NAME,
	FORGET_FOR_PROJECT_TOOL_NAME,
} from "./memoryTool";
export { SEARCH_PAST_CHATS_TOOL_NAME } from "./pastChatsTool";
export { SEARCH_KNOWLEDGE_TOOL_NAME } from "./knowledgeSearchTool";
export { SEARCH_HELP_TOOL_NAME } from "./helpSearchTool";
export { isNestedAgentTool } from "./nestedAgent";
export { DELEGATE_TOOL_NAME, RESEARCH_TOOL_NAME } from "./delegateTool";
export {
	TASK_START_TOOL_NAME,
	TASK_READ_TOOL_NAME,
	TASKS_TOOL_NAME,
	TASK_CANCEL_TOOL_NAME,
	TASK_SEND_TOOL_NAME,
} from "./backgroundTaskTools";
export { CONVERT_DOCUMENT_TOOL_NAME } from "./convertDocumentTool";
export { LOOK_DOC_TOOL_NAME } from "./lookDocTool";
export { DOC_EXTRACT_TOOL_NAME } from "./docExtractTool";
export { TRANSCRIBE_TOOL_NAME } from "./transcribeTool";
export { VIEW_IMAGE_TOOL_NAME } from "./viewImageTool";
export { GENERATE_IMAGE_TOOL_NAME } from "./generateImageTool";
export { SCHEDULE_TOOL_NAME } from "./scheduleTool";
export { THIS_SCHEDULE_TOOL_NAME } from "./thisScheduleTool";
export { BROWSE_TOOL_NAME } from "./toolNames";
export {
	AGENT_SESSIONS_TOOL_NAME,
	AGENT_START_TOOL_NAME,
	AGENT_SEND_TOOL_NAME,
	AGENT_READ_TOOL_NAME,
} from "./agentSessionTools";
export {
	DOC_OUTLINE_TOOL_NAME,
	DOC_READ_TOOL_NAME,
	DOC_EDIT_TOOL_NAME,
	DOC_CREATE_TOOL_NAME,
	DOC_CREATE_FROM_TEMPLATE_TOOL_NAME,
} from "./documentTools";

/**
 * Enablement policy lives here, per tool — never in the dispatch or gate
 * plumbing, which treats every builtin the same.
 */
export function getEnabledBuiltinTools(params: {
	conv: Pick<Conversation, "_id" | "plan" | "webSearch">;
	/** Hub namespace to name a Trackio Space in; absent when the run has no user. */
	namespace?: string;
	/** The turn's OIDC token; the gateway search tool meters the search to its owner. */
	token?: string;
	/** Ids of the `kind: "search"` models this caller may use; absent means none. */
	searchModelIds?: string[];
	/** Those backends' unified-search cards; absent means the basic request only. */
	searchBackends?: import("./gatewaySearchTool").SearchBackend[];
	/** The backend the admin chose, named to the gateway; absent lets the group policy decide. */
	searchBackend?: string;
	/** The user's web-search setting; on, the search builtin joins any conversation. */
	webSearchEnabled?: boolean;
	/**
	 * Keep what `web_fetch` extracts for the conversation across turns
	 * (`webFetchCache.ts`). Present means on; `userId` is the owner, absent
	 * for an anonymous session. Absent means the per-turn cache only.
	 */
	webFetchCache?: { userId?: ObjectId };
	/** URLs from user messages; search results join this set during the run. */
	allowedFetchUrls?: Set<string>;
	/** Pictures listed by pages this conversation read: `web_fetch` gets those without asking. */
	listedPictures?: Set<string>;
	/** Those that gave something else, in this turn or an earlier one. */
	notPictures?: Set<string>;
	/** The global tool-approval policy (ADR 0075). Absent means `manual`. */
	toolApprovalPolicy?: "always-allow" | "manual";
	/**
	 * Auto (ADR 0147): the policy above reads `always-allow` so a call the reviewer let through runs,
	 * but a builtin that fetches an address on its own (the knowledge tool) keeps `manual`'s rule: a
	 * page nobody supplied is read through `web_fetch` first, where the reviewer sees it.
	 */
	autoReview?: boolean;
	/** Tools this conversation has already approved (server-qualified names for MCP). */
	approvedTools?: Set<string>;
	/**
	 * Whether this turn may read and write the person's standing facts: the
	 * deployment flag (`CHAT_MEMORY_ENABLED`) and their own opt-in, resolved
	 * together by the caller. Two reads — a config key and a settings
	 * document — so it arrives here already decided, like `searchModelIds`.
	 * Absent or `false` withholds `remember` and `forget` entirely, which is
	 * also what an anonymous session gets: memory belongs to a user, and
	 * there is nowhere durable to put a fact without one.
	 */
	memoryEnabled?: boolean;
	/**
	 * The conversation's project, set only when the caller has confirmed that
	 * the deployment flag is on and this person is still a member of it.
	 * Adds `remember_for_project`/`forget_for_project` alongside the personal
	 * pair; independent of `memoryEnabled`, which is the person's own opt-in
	 * for facts about themselves.
	 */
	projectMemoryProjectId?: ObjectId;
	/**
	 * The conversation's project, set only when the caller has confirmed this person is still a
	 * member and the knowledge switch is on. Adds the knowledge-file tools (`add_knowledge_file`,
	 * `replace_knowledge_file`, `list_knowledge_files`) that write the project's space; independent
	 * of memory.
	 */
	projectFilesProject?: Project;
	/**
	 * Searching the project's earlier chats (`search_past_chats`, ADR 0139): the caller resolved that
	 * the chat's project indexes its chats, knowledge is on and this person is a member; `caller`
	 * is the reader. Absent offers no tool.
	 */
	pastChats?: { project: Project; caller: Caller };
	/**
	 * Searching the chat's own knowledge (`search_knowledge`): present when the chat has a project
	 * space with files or a knowledge base, knowledge is on and a user is signed in.
	 */
	knowledgeSearch?: { scope: KnowledgeScope; caller: Caller };
	/**
	 * The user's own knowledge bases attached to this chat or linked to its project, resolved by the
	 * caller with the knowledge switch on (`targets`), and the same question for each call
	 * (`resolve`). Only bases the person owns can be written. Offers the same three tools when there
	 * is at least one, with or without a project.
	 */
	knowledgeWrite?: { targets: WriteTargets; resolve: () => Promise<WriteTargets> };
	/**
	 * Whether `ask_user_question` joins this conversation even outside the ML
	 * Assistant preset (which always has it): the deployment switch
	 * `CHAT_ASK_USER_QUESTION_ENABLED`, resolved by the caller like memory's.
	 */
	askUserQuestionEnabled?: boolean;
	/**
	 * Whether a recent liveness probe of the configured Playwright renderer
	 * succeeded (`probePlaywrightHealth` in `#lib/server/fetching/playwright.ts`,
	 * cached ~30s). The caller resolves this — an async network probe has no
	 * business inside this otherwise-synchronous decision function, the same
	 * reason `searchModelIds` is resolved by the caller rather than fetched
	 * here. Absent or `false` withholds `web_fetch_structured` exactly as an
	 * unreachable renderer would; see that tool's own condition below for why
	 * this is strict where the admin panel (a different consumer of the same
	 * probe) is deliberately not.
	 */
	playwrightReachable?: boolean;
	/**
	 * Per-model user override for artifacts; wins over the model's
	 * supportsArtifacts flag in both directions. Resolved by the caller like
	 * `memoryEnabled`.
	 */
	artifactsOverride?: boolean;
	/**
	 * The turn's model capabilities for artifact gating: `supportsArtifacts`
	 * opts into artifacts, `supportsTools` decides tool-vs-tags mode, and an
	 * explicit `artifactsMode` wins over the default. Absent means no artifact
	 * surface at all — which is also what callers without a model get.
	 */
	modelArtifacts?: {
		supportsArtifacts?: boolean;
		supportsTools?: boolean;
		artifactsMode?: ArtifactsMode;
	};
	/**
	 * Effective tool-calling for the turn (`forceTools ?? supportsTools`),
	 * resolved by the caller. Decides tool-vs-tags mode alongside
	 * `modelArtifacts`. Absent counts as tools off, so the tool is withheld.
	 */
	toolsEnabled?: boolean;
	/**
	 * Canonical blocks this turn already appended, in order. Created fresh per
	 * turn by the caller (runMcpFlow) and shared with the artifact tool, so a
	 * later round of the same turn validates against earlier rounds' blocks —
	 * which are not in the database yet — instead of reporting them unknown.
	 */
	artifactTurnBlocks?: string[];
	/**
	 * Sub-agent delegation (`delegate`, and `research` where web search is
	 * available). Present only when the deployment switch is on and the caller
	 * has resolved the models this person may pick for a sub-agent; absent
	 * means neither tool is offered. Needs `toolsEnabled` as well.
	 */
	delegation?: { models: DelegateModel[] };
	/**
	 * Background tasks (ADR 0143): sub-agents that outlive the turn. The caller has resolved the
	 * deployment switch and that a user is signed in; needs `delegation` and `toolsEnabled` as well.
	 */
	backgroundTasks?: true;
	/**
	 * What the document service says it can do (`getCapabilities`, cached a
	 * minute), resolved by the caller: a network read has no place in this
	 * synchronous function, the same reason `playwrightReachable` arrives
	 * decided. Null or absent (not configured, or not answering) offers no
	 * `doc_*` tool; otherwise only the operations it lists are offered.
	 */
	documentCapabilities?: DocumentCapabilities | null;
	/**
	 * Whether the turn's model accepts images (`forceMultimodal ?? model.multimodal`), resolved by the
	 * caller, and the model's `toolImages` capability. `look_doc` shows the model pictures of pages, so a
	 * text-only model, or one whose pictures in tool turns are switched off, is not offered it.
	 */
	modelSeesImages?: boolean;
	/**
	 * Sending a file to the document reader (`doc_extract`): present only when the caller found that
	 * an upload would be read here (a reader the gateway resolves, or a direct OCR endpoint: a
	 * network read, resolved by the caller like the others) and the turn can call tools. Absent offers no tool.
	 */
	documentExtract?: DocExtractParams;
	/**
	 * Transcribing a recording of the conversation (`transcribe`): present only when a transcription
	 * model resolved for this person (`transcribeGate`, the resolution an audio attachment uses; a
	 * network read, so resolved by the caller) and the turn can call tools. Absent offers no tool.
	 */
	transcribe?: TranscribeParams;
	/** Whether pictures have been refused by this turn's model, shared with the request loop (`pictureMessages.ts`). */
	pictureState?: PictureState;
	/**
	 * Image generation (`generate_image`): present only when an image model resolved for this
	 * person (`resolveImageModel`, a network probe the caller makes, like `searchModelIds`).
	 * Absent offers no tool. `askFirst` is the administrator's approval switch, which
	 * `toolInvocation.ts` enforces; it does not change what is offered.
	 */
	imageGeneration?: { model: string; askFirst: boolean; billHeaders?: Record<string, string> };
	/**
	 * A scheduled run, with nobody watching: tools that park the turn for a person
	 * (the browser sandbox, questions) are left out, and `schedule` unless `ownSchedule` allows it.
	 */
	unattended?: boolean;
	/**
	 * The user did not send this turn: nothing is deleted (`helpers`, `agent_delete`). Also set
	 * on a resumed scheduled or woken turn, which is not `unattended`. `unattended` implies it.
	 */
	noDeletes?: boolean;
	/** What the client that asked can run; absent means unknown (`runsPython`). */
	clientAbilities?: readonly string[];
	/**
	 * Who the `schedule` tool may create schedules for: present only for a signed-in
	 * person on a deployment with scheduled chats on; absent means no tool.
	 */
	scheduling?: { timezone?: string };
	/**
	 * The schedule this turn is a run of: offers `this_schedule`. `mayCreate` is false in Ask
	 * mode, and for a schedule a run itself made, whose runs make no more.
	 */
	ownSchedule?: { id: string; mayCreate: boolean };
	/**
	 * The chat drives coding-agent sessions (`agent_*`, ADR 0106): present only when the caller
	 * resolved that /code is on for the deployment, the person holds `code_agents` and has a paired
	 * machine.
	 * Offered to a scheduled run too: the approval policy refuses them there unless it is on Allow.
	 */
	agentSessions?: {
		access?: () => Promise<import("./agentSessionTools").AgentAccess>;
	};
}): BuiltinTool[] {
	const tools: BuiltinTool[] = [];
	const noDeletes = params.unattended || params.noDeletes;

	const artifactsMode = artifactsModeForTurn({
		artifactsOverride: params.artifactsOverride,
		supportsArtifacts: params.modelArtifacts?.supportsArtifacts,
		supportsTools: params.modelArtifacts?.supportsTools,
		toolsEnabled: params.toolsEnabled,
		artifactsMode: params.modelArtifacts?.artifactsMode,
	});
	// Tool mode only: the tool writes the canonical inline blocks, so the tag
	// grammar stays out of the system prompt. Tags mode keeps today's prompt
	// and parser with no tool on offer.
	if (artifactsMode === "tool") {
		tools.push(createArtifactTool({ turnBlocks: params.artifactTurnBlocks }));
	}

	// Every tool-capable chat can keep a short plan for multi-step work. It
	// persists on the conversation and is shown to the model again on the next
	// turn (`injectPlanState`), so it needs the tool-calling the whole flow needs.
	if (params.toolsEnabled) {
		tools.push(createPlanTool(params.conv));
		tools.push(createHelpSearchBuiltin());
	}

	// Every conversation can put a decision to the person as options they click.
	if (params.askUserQuestionEnabled) {
		tools.push(askUserQuestionBuiltin);
	}

	// Gated on the deployment-level flag alone: absent flag = fences only,
	// exactly today's behavior. The tool withholds itself when the flag is off.
	tools.push(
		...createExecuteCodeBuiltin({
			unattended: params.unattended,
			viewImageOffered: params.modelSeesImages === true,
			clientAbilities: params.clientAbilities,
		})
	);

	// PDF conversion through the deployment's Gotenberg (the kit's `office`
	// profile). Gated on `CHAT_GOTENBERG_URL` alone: unset, nothing registers.
	tools.push(...createConvertDocumentBuiltin());

	// Typed Word, Excel and PowerPoint tools through the document service (ADR 0103).
	// Gated on the service being configured and answering, and on its capabilities.
	const documentTurn: DocumentTurnState = { touchedSlides: new Map() };
	tools.push(...createDocumentBuiltins(params.documentCapabilities, documentTurn));

	// Looking at pages: only for a model that sees images, and only where the document service draws
	// pages (and, for Office files, Gotenberg converts them). Otherwise absent, never an error at call time.
	if (params.modelSeesImages === true) {
		tools.push(
			...createLookDocBuiltins(params.documentCapabilities, documentTurn, params.pictureState)
		);
	}

	// Sending a file to the document reader (OCR): where an upload would have been read.
	if (params.documentExtract && params.toolsEnabled) {
		tools.push(...createDocExtractBuiltin(params.documentExtract));
	}

	// Transcribing a recording: where an audio attachment would have been transcribed.
	if (params.transcribe && params.toolsEnabled) {
		tools.push(...createTranscribeBuiltin(params.transcribe));
	}

	// Looking at an image file of the conversation (a photo, a crop made in the sandbox): any model that sees images.
	if (params.modelSeesImages === true) {
		tools.push(...createViewImageBuiltin(params.pictureState));
	}

	// Drawing images: only for a person an image model resolved for, and a model that calls tools.
	if (params.imageGeneration && params.toolsEnabled) {
		tools.push(
			...createGenerateImageBuiltin({
				model: params.imageGeneration.model,
				billHeaders: params.imageGeneration.billHeaders,
				token: params.token,
				modelSeesImages: params.modelSeesImages === true,
				pictureState: params.pictureState,
			})
		);
	}

	// Memory joins every conversation: a standing fact about somebody is as
	// relevant to one chat as another, and the whole point is that it survives
	// across them. Both switches are already folded into the one flag by the
	// caller.
	tools.push(
		...createMemoryBuiltins({
			enabled: params.memoryEnabled === true,
			...(params.projectMemoryProjectId
				? { project: { projectId: params.projectMemoryProjectId } }
				: {}),
		})
	);

	// The gateway's own search backends, metered to this caller. Two switches:
	// the caller's `webSearchEnabled` (the user's opt-out and the project
	// default, folded by runMcpFlow; there is no per-chat switch), and the
	// console's search tier, which says the deployment permits it. The tool
	// withholds itself when either is missing.
	const webAccessEnabled = params.webSearchEnabled ?? false;
	if (webAccessEnabled && (params.searchModelIds?.length ?? 0) > 0) {
		tools.push(
			...createGatewaySearchBuiltins({
				token: params.token,
				searchModelIds: params.searchModelIds ?? [],
				backend: params.searchBackend,
				searchBackends: params.searchBackends,
				allowedFetchUrls: params.allowedFetchUrls,
				rememberAddresses: (addresses) => rememberReadableAddresses(params.conv._id, addresses),
			})
		);
	}
	// Fetch needs the same consent as search. Offer it with a granted search
	// backend even when the user supplied no URL: search can add safe targets
	// during this run, and the tool list cannot change between model rounds.
	// A direct user URL does not require a granted search backend to be read.
	if (
		webAccessEnabled &&
		params.allowedFetchUrls &&
		(params.allowedFetchUrls.size > 0 || (params.searchModelIds?.length ?? 0) > 0)
	) {
		tools.push(
			createWebFetchBuiltin({
				allowedUrls: params.allowedFetchUrls,
				toolApprovalPolicy: params.toolApprovalPolicy,
				approvedTools: params.approvedTools,
				autoReview: params.autoReview,
				listedPictures: params.listedPictures,
				notPictures: params.notPictures,
				token: params.token,
				renderAvailable: rendererConfigured() && params.playwrightReachable === true,
				persist: params.webFetchCache
					? { conversationId: params.conv._id, userId: params.webFetchCache.userId }
					: undefined,
			})
		);
	}

	// Keeping something in the project's files or in a knowledge base of the user's. After
	// `web_fetch`, because `from_url` is offered exactly when `web_fetch` is, under its rules.
	if (params.projectFilesProject || (params.knowledgeWrite?.targets.writable.length ?? 0) > 0) {
		const fetchTool = tools.some((tool) => tool.name === WEB_FETCH_TOOL_NAME);
		tools.push(
			...createKnowledgeFileBuiltins({
				...(params.projectFilesProject ? { project: params.projectFilesProject } : {}),
				...(params.knowledgeWrite ? { knowledge: params.knowledgeWrite } : {}),
				token: params.token,
				artifactTurnBlocks: params.artifactTurnBlocks,
				...(fetchTool && params.allowedFetchUrls
					? {
							fetch: {
								allowedUrls: params.allowedFetchUrls,
								toolApprovalPolicy: params.autoReview ? "manual" : params.toolApprovalPolicy,
								approvedTools: params.approvedTools,
							},
						}
					: {}),
			})
		);
	}

	if (params.knowledgeSearch && params.token) {
		tools.push(
			...createKnowledgeSearchBuiltins({ ...params.knowledgeSearch, token: params.token })
		);
	}

	if (params.pastChats && params.token) {
		tools.push(...createPastChatsBuiltins({ ...params.pastChats, token: params.token }));
	}

	// `web_fetch_structured` needs a real, answering browser (it returns
	// `page.ariaSnapshot()`, which only exists because a page was actually
	// rendered) — two separate conditions, both required:
	//
	// 1. A renderer is configured (`PLAYWRIGHT_WS_ENDPOINT` is set, ADR 0167).
	//    Without one there is no browser at all. `web_fetch` itself needs no
	//    such check: a direct read is a perfectly good way to read a static
	//    page, so it stays offered either way (the condition just above this
	//    one). Read fresh on every call rather than cached: the stored
	//    configuration can change at runtime, and the tool list is rebuilt once
	//    per turn.
	// 2. `playwrightReachable`, the caller's recent liveness probe. A renderer
	//    being *configured* is not evidence it currently *works*, and
	//    advertising the tool anyway costs the model a wasted round on a call
	//    that cannot succeed; `renderWithPlaywright`'s own error is the
	//    backstop for a renderer that dies between this check and the call, not
	//    a substitute for making the check.
	if (
		webAccessEnabled &&
		rendererConfigured() &&
		params.playwrightReachable &&
		params.allowedFetchUrls &&
		(params.allowedFetchUrls.size > 0 || (params.searchModelIds?.length ?? 0) > 0)
	) {
		tools.push(
			createWebFetchStructuredBuiltin({
				toolApprovalPolicy: params.toolApprovalPolicy,
				approvedTools: params.approvedTools,
				autoReview: params.autoReview,
			})
		);
	}

	// Sub-agents come last so they can see which server-side tools this turn
	// offers. `research` is the web-only preset: only where web search is.
	if (params.toolsEnabled && params.delegation) {
		tools.push(
			...createDelegateTools({
				models: params.delegation.models,
				research: tools.some((tool) => tool.name === WEB_SEARCH_TOOL_NAME),
				background: params.backgroundTasks === true,
			})
		);
	}

	// Background tasks (ADR 0143): the same sub-agent loop, run past the turn.
	if (params.toolsEnabled && params.delegation && params.backgroundTasks) {
		tools.push(...createBackgroundTaskTools({ models: params.delegation.models }));
	}

	// The chat's sub-agents and background tasks, to tidy them on the user's request.
	if (params.toolsEnabled && params.delegation) {
		tools.push(
			createHelpersTool({
				tasks: params.backgroundTasks === true,
				unattended: noDeletes,
			})
		);
	}

	// The assistant may make a schedule; the approval gate decides whether the person confirms it
	// first (`scheduleTool.ts`). In a run nobody is watching, only where `ownSchedule` says so.
	if (
		params.scheduling &&
		params.toolsEnabled &&
		(params.ownSchedule ? params.ownSchedule.mayCreate : !params.unattended)
	) {
		tools.push(
			createScheduleTool({
				timezone: params.scheduling.timezone,
				token: params.token,
				...(params.ownSchedule ? { runOf: params.ownSchedule.id } : {}),
			})
		);
	}

	// A scheduled run may plan another check of its own schedule, or stop it. No gate: it reaches
	// nothing else.
	if (params.ownSchedule && params.toolsEnabled) {
		tools.push(createThisScheduleTool({ scheduleId: params.ownSchedule.id }));
	}

	if (params.agentSessions && params.toolsEnabled) {
		tools.push(
			...createAgentSessionBuiltins({
				access: params.agentSessions.access,
				unattended: noDeletes,
			})
		);
	}

	// External tools carry the guard sentence in their description (untrusted.ts).
	for (const tool of tools) {
		if (!EXTERNAL_BUILTIN_TOOLS.has(tool.name)) continue;
		const { function: fn } = tool.definition;
		tool.definition = {
			...tool.definition,
			function: { ...fn, description: withUntrustedSuffix(fn.description) },
		};
	}

	// A run nobody watches cannot park on a person: whatever would is withheld.
	// `execute_code` is held to the backend's answer rather than to `mayPark`: a
	// browser sandbox needs somebody's open page, so it is withheld here, while a
	// backend that runs without one (a server sandbox) would keep the tool.
	const unattendedCode = executionBackend(params.clientAbilities).supportsUnattended;
	return params.unattended
		? tools.filter((tool) =>
				tool.name === EXECUTE_CODE_TOOL_NAME ? unattendedCode : !tool.mayPark
			)
		: tools;
}

/**
 * The MCP flow used to bail whenever no MCP servers were selected, which also
 * withheld every builtin tool. Shared by all early-return sites so the rule
 * can't drift between them.
 */
export function shouldSkipMcpFlow(serverCount: number, builtinToolCount: number): boolean {
	return serverCount === 0 && builtinToolCount === 0;
}
