import type { ObjectId } from "mongodb";
import type { Conversation } from "$lib/types/Conversation";
import { artifactsModeForTurn, type ArtifactsMode } from "../artifacts";
import { createArtifactTool } from "./artifactTool";
import { askUserQuestionBuiltin } from "./askUserQuestion";
import { createGatewaySearchBuiltins, WEB_SEARCH_TOOL_NAME } from "./gatewaySearchTool";
import { createPlanTool } from "./planTool";
import { createDelegateTools, type DelegateModel } from "./delegateTool";
import { createWebFetchBuiltin } from "./webFetchTool";
import { createExecuteCodeBuiltin, EXECUTE_CODE_TOOL_NAME } from "./executeCodeTool";
import { executionBackend } from "$lib/server/codeExecution/backend";
import { createScheduleTool } from "./scheduleTool";
import { createAgentSessionBuiltins } from "./agentSessionTools";
import type { ProjectAgentProfile } from "$lib/types/AgentSession";
import { createConvertDocumentBuiltin } from "./convertDocumentTool";
import { createDocumentBuiltins, type DocumentTurnState } from "./documentTools";
import { createLookDocBuiltins } from "./lookDocTool";
import { createDocExtractBuiltin, type DocExtractParams } from "./docExtractTool";
import { createTranscribeBuiltin, type TranscribeParams } from "./transcribeTool";
import { createViewImageBuiltin } from "./viewImageTool";
import { createGenerateImageBuiltin } from "./generateImageTool";
import type { PictureState } from "../mcp/pictureMessages";
import type { DocumentCapabilities } from "$lib/server/documents/client";
import { createWebFetchStructuredBuiltin } from "./webFetchStructuredTool";
import { createMemoryBuiltins } from "./memoryTool";
import type { Project } from "$lib/types/Project";
import { createProjectFilesBuiltins } from "./projectFilesTool";
import { configuredBackend } from "$lib/server/fetching";
import { createBrowseTool, type BrowseToolParams } from "./browseTool";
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
export { isNestedAgentTool } from "./nestedAgent";
export { DELEGATE_TOOL_NAME, RESEARCH_TOOL_NAME } from "./delegateTool";
export { CONVERT_DOCUMENT_TOOL_NAME } from "./convertDocumentTool";
export { LOOK_DOC_TOOL_NAME } from "./lookDocTool";
export { DOC_EXTRACT_TOOL_NAME } from "./docExtractTool";
export { TRANSCRIBE_TOOL_NAME } from "./transcribeTool";
export { VIEW_IMAGE_TOOL_NAME } from "./viewImageTool";
export { GENERATE_IMAGE_TOOL_NAME } from "./generateImageTool";
export { SCHEDULE_TOOL_NAME } from "./scheduleTool";
export { BROWSE_TOOL_NAME } from "./browseTool";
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
	/** The global tool-approval policy (ADR 0075). Absent means `manual`. */
	toolApprovalPolicy?: "always-allow" | "manual";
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
	 * member and the knowledge switch is on. Adds the project-file tools (`add_project_file`,
	 * `replace_project_file`, `list_project_files`) that write the project's space; independent
	 * of memory.
	 */
	projectFilesProject?: Project;
	/**
	 * Whether `ask_user_question` joins this conversation even outside the ML
	 * Assistant preset (which always has it): the deployment switch
	 * `CHAT_ASK_USER_QUESTION_ENABLED`, resolved by the caller like memory's.
	 */
	askUserQuestionEnabled?: boolean;
	/**
	 * Whether a recent liveness probe of the configured Playwright renderer
	 * succeeded (`probePlaywrightHealth` in `$lib/server/fetching/playwright`,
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
	 * (the browser sandbox, questions) and the `schedule` tool are left out.
	 */
	unattended?: boolean;
	/**
	 * Who the `schedule` tool may create schedules for: present only for a signed-in
	 * person on a deployment with scheduled chats on; absent means no tool.
	 */
	scheduling?: { timezone?: string };
	/**
	 * The chat drives coding-agent sessions (`agent_*`, ADR 0106): present only when the caller
	 * resolved that /code is on for the deployment, the person holds `code_agents` and has a paired
	 * machine. `profile` is their own default target for this chat's project, when there is one.
	 * Offered to a scheduled run too: the approval policy refuses them there unless it is on Allow.
	 */
	agentSessions?: { profile?: ProjectAgentProfile | null };
	/**
	 * Browser use (`browse`, ADR 0116): present only when the deployment switch is on and the
	 * caller found an online machine of the user's with a browser runtime
	 * (`browseMachinesFor`, a network read like the others). Absent offers no tool.
	 */
	browse?: BrowseToolParams;
}): BuiltinTool[] {
	const tools: BuiltinTool[] = [];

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

	if (params.projectFilesProject) {
		tools.push(
			...createProjectFilesBuiltins({
				project: params.projectFilesProject,
				token: params.token,
			})
		);
	}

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
				token: params.token,
				renderAvailable:
					configuredBackend() === "playwright" && params.playwrightReachable === true,
				persist: params.webFetchCache
					? { conversationId: params.conv._id, userId: params.webFetchCache.userId }
					: undefined,
			})
		);
	}

	// `web_fetch_structured` needs a real, answering browser (it returns
	// `page.ariaSnapshot()`, which only exists because a page was actually
	// rendered) — two separate conditions, both required:
	//
	// 1. The configured fetch backend is specifically `playwright`. `direct`
	//    has no browser at all, and `pystino` is a deliberate stub that
	//    refuses with a message rather than working. `web_fetch` itself needs
	//    no such check: `direct` is a perfectly good way to read a static
	//    page, so it stays offered on every backend (the condition just above
	//    this one). Read fresh on every call rather than cached: `FETCH_BACKEND`
	//    is the one config key the admin panel writes at runtime
	//    (Administration → Fetching), and the tool list is rebuilt once per
	//    turn, so a live switch to `direct` must stop advertising a tool that
	//    would immediately fail — not leave it offered until a restart.
	// 2. `playwrightReachable`, the caller's recent liveness probe. Selecting
	//    `playwright` is a configuration a deployment can hold before the
	//    overlay is even deployed — a legitimate order of operations, and one
	//    the admin panel deliberately still allows (see its own route) — so
	//    the backend being *configured* is not evidence it currently *works*.
	//    Advertising the tool anyway costs the model a wasted round on a call
	//    that cannot succeed; `renderWithPlaywright`'s own "may not be
	//    deployed" error is the backstop for a renderer that dies between
	//    this check and the call, not a substitute for making the check.
	if (
		webAccessEnabled &&
		configuredBackend() === "playwright" &&
		params.playwrightReachable &&
		params.allowedFetchUrls &&
		(params.allowedFetchUrls.size > 0 || (params.searchModelIds?.length ?? 0) > 0)
	) {
		tools.push(
			createWebFetchStructuredBuiltin({
				toolApprovalPolicy: params.toolApprovalPolicy,
				approvedTools: params.approvedTools,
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
			})
		);
	}

	// The assistant may propose a schedule; it exists only once the person confirms it on the
	// approval card (`scheduleTool.ts`). Never in a run nobody is watching.
	if (params.scheduling && params.toolsEnabled && !params.unattended) {
		tools.push(createScheduleTool({ timezone: params.scheduling.timezone }));
	}

	if (params.agentSessions && params.toolsEnabled) {
		tools.push(...createAgentSessionBuiltins({ profile: params.agentSessions.profile }));
	}

	// A computer, or this app's own window (ADR 0122), or a refusal the tool must still say aloud.
	if (
		params.browse &&
		params.toolsEnabled &&
		(params.browse.machines.length > 0 || params.browse.window || params.browse.refusal)
	) {
		tools.push(createBrowseTool(params.browse));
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
	const unattendedCode = executionBackend().supportsUnattended;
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
