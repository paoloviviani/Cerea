import { gatewayFetch } from "#lib/server/gatewayFetch.ts";
import { notTheUsers } from "#lib/utils/messageOrigin.ts";
import { collections } from "#lib/server/database.ts";
import type { MessageUpdate } from "#lib/types/MessageUpdate.ts";
import type { McpServerConfig } from "#lib/server/mcp/httpClient.ts";
import { mcpLocalsFor, type ResolvedServer } from "#lib/server/mcp/selection.ts";
import { createConnectorRuntime, type TurnConnectorRuntime } from "./connectorRuntime";
import { connectorCatalogNotice, createLoadToolsBuiltin } from "../builtinTools/loadToolsTool";
import { callableServers } from "#lib/server/mcp/serverOverlays.ts";
import { getOpenAiToolsForMcp } from "#lib/server/mcp/tools.ts";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { isPlaywrightConfig } from "#lib/server/browser/playwrightHints.ts";
import { isPlaywrightConnectorId } from "#lib/server/mcp/localUrl.ts";
import { buildToolPreprompt, unavailableConnectorsNotice } from "../utils/toolPrompt";
import type { EndpointMessage } from "../../endpoints/endpoints";
import {
	createBrowserLeaseScope,
	type BrowserLeaseScope,
} from "#lib/server/browser/playwrightLease.ts";
import type { PictureState } from "./pictureMessages";
import { createToolBlocker } from "./toolBlocker";
import type { TextGenerationContext } from "../types";
import { buildImageRefResolver } from "./fileRefs";
import { playwrightToolOf, trimPlaywrightPageText } from "#lib/server/browser/playwrightTrim.ts";
import { prepareMessagesWithFiles } from "#lib/server/textGeneration/utils/prepareFiles.ts";
import {
	historyImageOptions,
	imageProcessorOptionsFor,
	makeImageProcessor,
} from "#lib/server/endpoints/images.ts";
import { logger } from "#lib/server/logger.ts";
import { AbortedGenerations } from "#lib/server/abortedGenerations.ts";
import { withoutContentLength } from "#lib/server/undiciCompat.ts";
import { guardReasoningEffort, type SdkEffort } from "#lib/server/reasoningEffort.ts";
import { createRepeatedCallGuard } from "./repeatedCallGuard";
import { withRepairedToolSchemas } from "#lib/server/mcp/schemaRepair.ts";
import { createSchemaPreflightGuard } from "#lib/server/mcp/preflightGuard.ts";
import { composeGuards } from "./toolGuard";
import { StreamIdleError, streamIdleTimeoutMs } from "../utils/idleTimeout";
import { getEnabledBuiltinTools, isNestedAgentTool, shouldSkipMcpFlow } from "../builtinTools";
import { artifactsEnabledForTurn, artifactsModeForTurn, type ArtifactsMode } from "../artifacts";
import { EXECUTE_CODE_TOOL_NAME } from "../builtinTools/executeCodeTool";
import { DELEGATE_TOOL_NAME } from "../builtinTools/delegateTool";
import { backgroundTasksEnabled } from "#lib/server/backgroundTasks/limits.ts";
import { VIEW_IMAGE_TOOL_NAME } from "../builtinTools/viewImageTool";
import { DOC_OUTLINE_TOOL_NAME } from "../builtinTools/documentTools";
import { DOC_EXTRACT_TOOL_NAME } from "../builtinTools/docExtractTool";
import { DOC_READ_TOOL_NAME, LOOK_DOC_TOOL_NAME } from "../builtinTools/toolNames";
import { resolveWebSearchFor } from "#lib/server/webSearch/config.ts";
import { UNTRUSTED_SYSTEM_LINE } from "../untrusted";
import { canonicalUrl } from "../builtinTools/webFetchTool";
import { addressesInText } from "#lib/utils/webAddress.ts";
import { readableAddressesOf } from "#lib/server/readableAddresses.ts";
import { listedPicturesOf } from "#lib/server/webFetchCache.ts";
import { injectPlanState, PLAN_TOOL_NAME } from "../builtinTools/planTool";
import { billToHeader } from "#lib/server/billTo.ts";
import { turnTagHeader } from "#lib/server/turnCost.ts";
import { sessionHeader } from "#lib/server/sessionHeader.ts";
import {
	TurnStatsCollector,
	type CallReport,
	redactionRequestHeaders,
} from "#lib/server/turnStats.ts";
import { hiddenAdminInstructions } from "#lib/server/adminInstructions.ts";
import { rendererConfigured } from "#lib/server/fetching/index.ts";
import { getCapabilities as getDocumentCapabilities } from "#lib/server/documents/client.ts";
import { approvalStateFor, resolveToolApprovalPolicy } from "../toolApprovalPolicy";
import type { ToolReviewer } from "#lib/types/ChatToolReview.ts";
import { chatToolReviewer, gateFor, getChatToolAutoConfig } from "#lib/server/review/chatTools.ts";
import type { ModelPromptInput, PriorCall } from "#lib/server/review/context.ts";
import type { Message } from "#lib/types/Message.ts";
import { userMessagesOf, withRunContext } from "#lib/server/review/runHistory.ts";
import { resumeAnsweredSubAgents } from "../builtinTools/subAgentApprovals";
import { createSubAgentTime } from "#lib/server/generation/subAgentTime.ts";
import { wouldMakeWay } from "#lib/server/generation/waitingMessages.ts";
import { createRefreshAuth } from "../utils/freshAuth";
import { isAppSessionId } from "#lib/server/appSignIn/sessionId.ts";
import { getSchedule } from "#lib/server/schedules/store.ts";
import { SCHEDULE_HEADER } from "#lib/server/schedules/runHeader.ts";
import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import { agentSessionsOffer } from "../builtinTools/agentSessionTools";
import { appConfig } from "#lib/server/appConfig.ts";
import { runAgentLoop } from "../agentLoop/engine";
import {
	buildTurnPolicy,
	type McpFlowResult,
	type TurnCompletionBase,
} from "../agentLoop/turnPolicy";
import { findSettings } from "#lib/server/settingsStore.ts";

export type RunMcpFlowContext = Pick<
	TextGenerationContext,
	| "model"
	| "conv"
	| "forceMultimodal"
	| "forceTools"
	| "reasoningEffort"
	| "reasoningOverride"
	| "artifactsOverride"
	| "locals"
	| "generationId"
	| "subAgentTime"
	| "messageId"
	| "clientAbilities"
	| "givenTexts"
> & { messages: EndpointMessage[] };

// Only "not_applicable" means MCP never ran and the caller should generate normally.
// Every other result has already emitted its own final answer.
export type { McpFlowResult };

// The turn's limits and the truncated-call nudge live with the agent loop (ADR 0164).
export {
	MAX_TOOL_ROUNDS,
	MAX_TURN_MS,
	MAX_TURN_TOKENS,
	turnLimitInstruction,
	type TurnLimit,
} from "../agentLoop/budgets";
export { truncatedToolCallNudge } from "../agentLoop/repairs";

/**
 * One turn of the tool loop. The turn holds the lease on the computers whose Playwright browser it
 * drives (ADR 0144) from its first call to that browser until this generator ends, however it ends.
 */
export async function* runMcpFlow(
	args: Omit<RunMcpFlowInnerArgs, "browserLeases">
): AsyncGenerator<MessageUpdate, McpFlowResult, undefined> {
	const browserLeases = createBrowserLeaseScope();
	try {
		return yield* runMcpFlowInner({ ...args, browserLeases });
	} finally {
		await browserLeases.releaseAll();
	}
}

type RunMcpFlowInnerArgs = RunMcpFlowContext & {
	/** The provider measured the history as fitting (compaction): replay all of it, unflattened. */
	historyFits?: boolean;
	preprompt?: string;
	/** What was retrieved for this turn's question: sent on the latest user message, not in the system prompt. */
	turnContext?: string;
	/** The line about PDFs the user edited, given the tool of this turn that reads them (ADR 0168). */
	pdfEditsNote?: (readWith: string | null) => Promise<string | null>;
	/** The line about files the user saved from their own app, given this turn's tools. */
	appEditsNote?: (tools: ReadonlySet<string>) => Promise<string | null>;
	/** The administrator's block, already at the start of `preprompt`: moved to the very front here. */
	adminInstructions?: string;
	abortSignal?: AbortSignal;
	abortController?: AbortController;
	promptedAt?: Date;
	browserLeases: BrowserLeaseScope;
	/** See `TextGenerationContext`. */
	ip?: string;
	resumed?: boolean;
	onMadeWay?: () => void;
	/** Only carry on the helpers that paused on an approval (ADR 0147), then end: no model round. */
	resumeSubAgentsOnly?: boolean;
	/**
	 * The branch's messages as stored, before `preprocessMessages` (which puts clipboard pastes ahead
	 * of the typed text). The reviewer's view of what the user wrote is built from these (ADR 0156).
	 */
	reviewMessages?: ReadonlyArray<Pick<Message, "from" | "content" | "origin" | "createdAt">>;
};

async function* runMcpFlowInner({
	browserLeases,
	model,
	conv,
	messages,
	forceMultimodal,
	forceTools,
	reasoningEffort,
	reasoningOverride,
	artifactsOverride,
	locals,
	generationId,
	messageId,
	preprompt,
	turnContext: givenTurnContext,
	pdfEditsNote,
	appEditsNote,
	adminInstructions,
	abortSignal,
	abortController,
	subAgentTime: givenSubAgentTime,
	resumeSubAgentsOnly,
	ip,
	resumed,
	onMadeWay,
	promptedAt,
	reviewMessages,
	clientAbilities,
	historyFits,
	givenTexts,
}: RunMcpFlowInnerArgs): AsyncGenerator<MessageUpdate, McpFlowResult, undefined> {
	// Helper to check if generation should be aborted via DB polling
	// Also triggers the abort controller to cancel active streams/requests
	const checkAborted = (): boolean => {
		if (abortSignal?.aborted) return true;
		const abortTime = AbortedGenerations.getInstance().getAbortTime(conv._id.toString());
		if (abortTime && promptedAt && abortTime > promptedAt) {
			// Trigger the abort controller to cancel active streams
			if (abortController && !abortController.signal.aborted) {
				abortController.abort();
			}
			return true;
		}
		return false;
	};
	// The gateway's search tool is metered to the person asking, so it needs
	// their token and their own search-tier grants; both are read here, where
	// the turn's identity is already in hand, and the tool withholds itself
	// when either is missing. The user-side switch is their web-search
	// setting. The settings doc is keyed the way the
	// settings API keys it: by user when signed in, by session otherwise.
	const turnToken = locals?.token;
	const identityUser = locals?.user;
	const identitySession = locals?.sessionId;
	const serverSettings = identityUser
		? await findSettings({ userId: identityUser._id })
		: identitySession
			? await findSettings({ sessionId: identitySession })
			: null;
	// Trusted from the start: addresses the user wrote, and those this conversation's searches
	// returned or it was already allowed to read. The search builtin adds its own results to this
	// set, so an assistant cannot manufacture a fetch target by writing a URL into its response.
	const allowedFetchUrls = new Set([
		...messages
			// Not what the server or another chat's model wrote in the user's place.
			.filter((message) => message.from === "user" && !notTheUsers(message.origin))
			.flatMap((message) => addressesInText(message.content)),
		...(await readableAddressesOf(conv._id)),
	]);
	// Pictures listed by the pages this conversation read, in this turn or an earlier one.
	const listedPictures = new Set<string>();
	const notPictures = new Set<string>();
	try {
		const known = await listedPicturesOf({ conversationId: conv._id, userId: identityUser?._id });
		for (const url of known.listed) {
			const canonical = canonicalUrl(url);
			if (canonical) listedPictures.add(canonical);
		}
		for (const url of known.notPictures) notPictures.add(url);
	} catch (err) {
		// Only spares a question: without it the user is asked.
		logger.warn({ err: String(err) }, "web_fetch_listed_pictures_failed");
	}
	// Web search has no per-chat switch: the user's opt-out
	// (`Settings.webSearchEnabled === false`) wins, then a project that turns
	// it off, otherwise it is on (see `resolveWebSearchEnabled`).
	let projectWebSearchDefault: boolean | undefined;
	try {
		if (conv.projectId) {
			const project = await collections.projects.findOne({ _id: conv.projectId });
			if (typeof project?.defaultWebSearch === "boolean") {
				projectWebSearchDefault = project.defaultWebSearch;
			}
		}
	} catch {
		// A project that cannot be read contributes no default; the turn still runs.
	}
	const { resolveWebSearchEnabled } = await import("#lib/server/webSearchDefaults.ts");
	// Chat override, then the user's setting, then `manual` (ADR 0075) — the
	// same defaults-vs-state split `webSearch` already uses. Resolved once so
	// the builtin's gate and the MCP pre-call checkpoint below agree.
	// A scheduled run has nobody to approve anything: whatever the user's policy or earlier grants
	// say, every tool that needs approval is refused (the web_fetch URL gate stays as it is).
	const { policy: toolApprovalPolicy, approvedTools } = approvalStateFor({
		scheduledRun: locals?.scheduledRun,
		policy: resolveToolApprovalPolicy(conv, serverSettings),
		approvedTools: conv.approvedTools ?? [],
	});
	// The chat's second option is Allow or Auto, as the administrator chose (ADR 0147). Under Auto the
	// gate is `manual` with a reviewer in front of each card, so a call the reviewer is not sure of
	// still reaches the person, and an unattended run is refused it. A deployment set to Auto
	// without a usable reviewer gives the person cards (Ask), never Allow. The builtins keep reading
	// `toolApprovalPolicy` (their own checks run after the gate cleared a call).
	let gatePolicy: "always-allow" | "manual" = toolApprovalPolicy;
	const reviewUserMessages = userMessagesOf(reviewMessages ?? messages);
	// A schedule's prompt that the assistant or an agent wrote is not the user's words: it goes to the
	// reviewer's part 2, labelled with its writer (ADR 0156).
	const promptWriter = locals?.scheduledRun?.promptWriter;
	const reviewModelPrompts: ModelPromptInput[] = [];
	if (promptWriter) {
		const turnPrompt = userMessagesOf(reviewMessages ?? messages).at(-1)?.text ?? "";
		if (turnPrompt.trim()) {
			reviewModelPrompts.push({
				writer:
					promptWriter === "chat"
						? "the chat assistant (a schedule's prompt)"
						: "a coding agent (a schedule's prompt)",
				text: turnPrompt.replace(SCHEDULE_HEADER, ""),
			});
		}
	}
	const reviewRun: { calls: PriorCall[]; explanation: string } = { calls: [], explanation: "" };
	let toolReviewer: ToolReviewer | undefined;
	let autoReview = false;
	if (toolApprovalPolicy === "always-allow" && locals?.user) {
		const autoConfig = await getChatToolAutoConfig();
		const gate = gateFor(toolApprovalPolicy, autoConfig);
		gatePolicy = gate.gatePolicy;
		autoReview = gate.autoReview;
		if (gate.useReviewer) {
			// The reviewer reads the user's own words and what this run did so far (ADR 0156), from
			// the branch and the rounds already finished; `reviewRun` is filled as the loop goes.
			toolReviewer = withRunContext(
				chatToolReviewer({
					userId: locals.user._id,
					conversationId: conv._id.toString(),
					conversationTitle: conv.title ?? "",
					turnToken: locals.token,
					config: autoConfig,
				}),
				() => ({
					userMessages: reviewUserMessages,
					...(reviewModelPrompts.length ? { modelPrompts: reviewModelPrompts } : {}),
					priorCalls: reviewRun.calls,
					...(reviewRun.explanation ? { agentExplanation: reviewRun.explanation } : {}),
				})
			);
		}
	}
	// Resolved here, not inside getEnabledBuiltinTools: an async network probe
	// has no business in that otherwise-synchronous decision function, the
	// same reason searchModelIds is resolved by this caller too. Only probed
	// when a renderer is configured — a probe against a deployment with none
	// would just be a wasted request to nothing.
	let playwrightReachable = false;
	if (rendererConfigured()) {
		const { probePlaywrightHealth } = await import("#lib/server/fetching/playwright.ts");
		playwrightReachable = (await probePlaywrightHealth()).reachable;
	}
	// Both halves of the memory gate, resolved together: the operator's
	// deployment flag and this person's own opt-in, which defaults off. An
	// anonymous turn has no settings document and therefore no memory, which
	// is the right answer anyway — there is nowhere durable to write a fact.
	const { memoryEnabled } = await import("#lib/server/memoryEnabled.ts");
	const memoryAllowed = memoryEnabled() && serverSettings?.memoryEnabled === true;
	// The project pair is offered on the deployment flag and current
	// membership alone, not the personal opt-in: see `projectForMemory`.
	const { projectForMemory } = await import("#lib/server/projects.ts");
	const memoryProject = await projectForMemory(conv.projectId, locals);
	// The project-file tools: a member of the conversation's project, with knowledge on.
	const filesProject = await (
		await import("#lib/server/projects.ts")
	).projectForFiles(conv.projectId, locals);
	// Searching the project's earlier chats (ADR 0139): a member, knowledge on, the switch on.
	const pastChatsProject = await (
		await import("#lib/server/projects.ts")
	).projectForPastChats(conv.projectId, locals);
	// Searching the chat's own knowledge (`search_knowledge`): the stores the automatic retrieval uses.
	const knowledgeScope = await (
		await import("#lib/server/projects.ts")
	).knowledgeScopeFor(conv.projectId, conv.knowledgeBaseIds, locals);
	const pastChatsCaller =
		pastChatsProject || knowledgeScope
			? await (await import("#lib/server/knowledge/service.ts")).callerFrom(locals as App.Locals)
			: undefined;
	// The user's own knowledge bases of this chat (attached, or linked to its project) that the
	// assistant may add files to: only those they own.
	const knowledgeWrite = await (
		await import("#lib/server/knowledge/assistantFiles.ts")
	).knowledgeWriteFor(conv._id, locals);
	const modelSupportsTools = Boolean(model.supportsTools);
	// Canonical blocks this turn's artifact calls already appended, in order.
	// Later rounds validate against earlier rounds' blocks through this, since
	// those blocks are not in the database yet.
	const artifactTurnBlocks: string[] = [];
	// Tool mode needs tools on; the per-model override wins in both directions.
	const artifactToolsEnabled = (forceTools ?? modelSupportsTools) as boolean;
	// Image generation: a model resolved for this person (a catalogue probe with a short
	// deadline, remembered 30s) and the administrator's approval switch. Started here and
	// awaited where the tool list is built, so a cache miss overlaps the rest of the turn's setup.
	const imageGenerationPromise = (async () => {
		if (!(turnToken && artifactToolsEnabled)) return undefined;
		try {
			const { resolveImageModel, imageAskFirst } = await import("#lib/server/imageGeneration.ts");
			const image = await resolveImageModel(turnToken);
			if (!image.model) return undefined;
			return {
				model: image.model,
				askFirst: await imageAskFirst(),
				billHeaders: {
					...billToHeader(locals?.billingOrganization),
					...turnTagHeader(messageId, conv._id),
				},
			};
		} catch (err) {
			logger.warn(
				{ err: String(err) },
				"[images] could not resolve an image model; none this turn"
			);
			return undefined;
		}
	})();
	const artifactsEnabled = artifactsEnabledForTurn({
		artifactsOverride,
		supportsArtifacts: model.supportsArtifacts,
	});
	const artifactsMode: ArtifactsMode = artifactsModeForTurn({
		artifactsOverride,
		supportsArtifacts: model.supportsArtifacts,
		toolsEnabled: artifactToolsEnabled,
		artifactsMode: model.artifactsMode,
	});
	const webSearch = await resolveWebSearchFor(turnToken);
	// Sub-agents: the deployment switch, then the models this person may pick
	// for one. Resolved here, like the search grants, because the second is a
	// network read that has no place in the synchronous builtin list.
	const { delegationEnabled, delegationModelsFor } = await import("#lib/server/delegation.ts");
	const delegation =
		artifactToolsEnabled && delegationEnabled()
			? { models: await delegationModelsFor(locals) }
			: undefined;
	// The document service's capabilities (cached a minute); null when it is
	// not configured or not answering. Resolved here like the probe above.
	const documentCapabilities = await getDocumentCapabilities();
	// `doc_extract` is offered where an upload would have been read: the same question, the same reader.
	const documentExtract = artifactToolsEnabled
		? await (await import("#lib/server/files/extractGate.ts")).docExtractGate(locals, turnToken)
		: undefined;
	// `transcribe` is offered where an audio attachment would have been transcribed: the same model resolution.
	const transcribeGate = artifactToolsEnabled
		? await (await import("#lib/server/files/transcribeGate.ts")).transcribeGate(turnToken)
		: undefined;
	const transcribe = transcribeGate
		? {
				...transcribeGate,
				billHeaders: {
					...billToHeader(locals?.billingOrganization),
					...turnTagHeader(messageId, conv._id),
				},
			}
		: undefined;
	// Set when the endpoint rejects a request carrying look_doc pictures: no more pictures this turn.
	const pictureState: PictureState = { unavailable: false };
	const imageGeneration = await imageGenerationPromise;
	// The chat drives coding-agent sessions (ADR 0106): /code on, the person holds `code_agents`,
	// and a paired machine exists. Resolved here (network-free but two reads), like the memory flags.
	const agentOffer = artifactToolsEnabled ? await agentSessionsOffer(locals) : undefined;
	const agentSessions = agentOffer && "offered" in agentOffer ? agentOffer.offered : undefined;
	const agentToolsWhy = agentOffer && "reason" in agentOffer ? agentOffer.reason : "";
	// A scheduled run's own schedule, read now: what it may make depends on who made it.
	const ownSchedule = await ownScheduleOf(locals);

	const builtinTools = getEnabledBuiltinTools({
		conv,
		...(imageGeneration ? { imageGeneration } : {}),
		documentCapabilities,
		...(documentExtract ? { documentExtract } : {}),
		...(transcribe ? { transcribe } : {}),
		// The model sees images (or the user's switch says so) and its pictures-in-tool-turns capability is not off.
		modelSeesImages: Boolean(forceMultimodal ?? model.multimodal) && !model.toolImagesOff,
		pictureState,
		memoryEnabled: memoryAllowed,
		...(memoryProject ? { projectMemoryProjectId: memoryProject._id } : {}),
		...(filesProject ? { projectFilesProject: filesProject } : {}),
		...(knowledgeScope && pastChatsCaller
			? { knowledgeSearch: { scope: knowledgeScope, caller: pastChatsCaller } }
			: {}),
		...(pastChatsProject && pastChatsCaller
			? { pastChats: { project: pastChatsProject, caller: pastChatsCaller } }
			: {}),
		...(knowledgeWrite ? { knowledgeWrite } : {}),
		askUserQuestionEnabled: (
			await import("#lib/server/askUserQuestionEnabled.ts")
		).askUserQuestionEnabled(),
		namespace: locals?.user?.username,
		token: turnToken,
		// None where the user's group has web search off, though other backends may be granted.
		searchModelIds: webSearch.available ? webSearch.backends.map((backend) => backend.id) : [],
		searchBackends: webSearch.backends,
		webSearchEnabled: resolveWebSearchEnabled({
			projectDefault: projectWebSearchDefault,
			settingsEnabled: serverSettings?.webSearchEnabled,
		}),
		allowedFetchUrls,
		listedPictures,
		notPictures,
		webFetchCache: { userId: identityUser?._id as import("mongodb").ObjectId | undefined },
		playwrightReachable,
		toolApprovalPolicy,
		...(autoReview ? { autoReview: true } : {}),
		approvedTools,
		artifactsOverride,
		modelArtifacts: {
			supportsArtifacts: model.supportsArtifacts,
			supportsTools: modelSupportsTools,
			artifactsMode: model.artifactsMode,
		},
		toolsEnabled: artifactToolsEnabled,
		artifactTurnBlocks,
		...(delegation ? { delegation } : {}),
		...(delegation && locals?.user && backgroundTasksEnabled()
			? { backgroundTasks: true as const }
			: {}),
		// A scheduled run has nobody to park on: its sandbox and questions are withheld, and
		// it never proposes a schedule of its own.
		...(locals?.scheduledRun ? { unattended: true } : {}),
		// Nor may a resume of such a turn delete: the answer to its card is not a send.
		...(locals?.forSchedule ? { noDeletes: true } : {}),
		clientAbilities,
		...(locals?.user && schedulesEnabled() ? { scheduling: { timezone: locals.timezone } } : {}),
		...(ownSchedule ? { ownSchedule } : {}),
		...(agentSessions ? { agentSessions } : {}),
	});
	// Skills (Phase 1, ADR 0072): the `load_skill` builtin joins when the
	// turn has any enabled skill, so the model loads a body mid-turn through
	// the normal tool flow. The result is prompt text the model reads next
	// round — skill content never reaches an exec API, and Python runs only
	// where the model puts the procedure, client-side, through the existing
	// sandbox tools.
	{
		const { includeSkillLoadBuiltin } = await import("#lib/server/skills/service.ts");
		const skillsUserId = locals?.user?._id;
		await includeSkillLoadBuiltin(builtinTools, skillsUserId);
	}
	// Built here so it spans the turn's rounds; chained below, once the tool
	// mapping the schema check reads exists.
	const repeatedCallGuard = createRepeatedCallGuard();
	// Also spans the turn: a tool that failed the same way twice is not called
	// again this turn, whatever arguments the model writes for it.
	const toolBlocker = createToolBlocker();

	// The connectors this turn may use (ADR 0104): resolved on the server from the deployment's
	// policies, this person's switches and what the conversation has loaded. The route and the
	// sweepers already did that and attached it; a caller that did not gets it resolved here.
	let turnMcp = locals?.mcp;
	if (!turnMcp) {
		try {
			turnMcp = await mcpLocalsFor(conv, identityUser?._id);
		} catch (err) {
			logger.warn({ err: String(err) }, "[mcp] connectors could not be resolved; none this turn");
		}
	}
	const turnConnectors = turnMcp?.connectors ?? [];

	// What may be called of a server this turn: public HTTPS only, plus the per-server header
	// overlays. Applied to the connectors loaded at the start and again to each one loaded later.
	const prepareServers = (input: ResolvedServer[]): McpServerConfig[] =>
		callableServers(input, locals?.token);

	// The servers loaded now: always loaded, then what the conversation loaded earlier. The
	// rest are lines for the assistant (`load_tools`), and nothing contacts them until then.
	// Changed in place as connectors are loaded, so dispatch and sub-agents see the new ones.
	const servers: McpServerConfig[] = prepareServers(turnMcp?.servers ?? []);
	logger.debug(
		{
			loaded: servers.map((s) => s.name),
			catalogue: turnConnectors.filter((c) => !c.alwaysLoaded).map((c) => c.name),
		},
		"[mcp] connectors for this turn"
	);

	// `load_tools` is offered whenever there is a connector the assistant can load, loaded
	// already or not, so the tool list does not change from one turn to the next.
	let connectorRuntime: TurnConnectorRuntime | undefined;
	if (turnConnectors.some((c) => !c.alwaysLoaded)) {
		builtinTools.push(
			createLoadToolsBuiltin({
				get version() {
					return connectorRuntime?.version ?? 0;
				},
				load: async (names) => (connectorRuntime ? connectorRuntime.load(names) : []),
			})
		);
	}

	logger.debug(
		{ count: servers.length, servers: servers.map((s) => s.name) },
		"[mcp] servers configured"
	);
	if (shouldSkipMcpFlow(servers.length, builtinTools.length)) {
		return "not_applicable";
	}

	// Gate MCP flow based on model tool support (aggregated) with user override.
	// The override wins in both directions: an explicit `false` skips the flow
	// for a tools-advertised model, `true` runs it for one that is not.
	try {
		const supportsTools = Boolean(model.supportsTools);
		const toolsEnabled = forceTools ?? supportsTools;
		logger.debug(
			{
				model: model.id ?? model.name,
				supportsTools,
				forceTools,
				toolsEnabled,
			},
			"[mcp] tools gate evaluation"
		);
		if (!toolsEnabled) {
			logger.info(
				{ model: model.id ?? model.name },
				"[mcp] tools disabled for model; skipping MCP flow"
			);
			return "not_applicable";
		}
	} catch {
		// If anything goes wrong reading the flag, proceed (previous behavior)
	}

	const resolveFileRef = buildImageRefResolver(messages);
	const imageOptions = imageProcessorOptionsFor(model);
	const imageProcessor = makeImageProcessor(imageOptions);
	// One budget for the whole request: the attachments' images are fitted first (and say what they came
	// to), and each round's tool pictures get what is left, never less than a small floor.
	const imageStats = { bytes: 0 };
	const historyProcessor = makeImageProcessor(historyImageOptions(imageOptions));
	const imageTotalBytes = imageOptions.totalBudgetMB * 1000 * 1000;

	// Declared outside the try so the catch can see it: whether the user has been shown
	// anything for this turn, which decides whether a failure is recoverable.
	let producedOutput = false;

	try {
		// Only the loaded connectors are listed (cached per server). The rest are lines for the
		// assistant and cost no connection (ADR 0104).
		const {
			tools: mcpTools,
			mapping,
			unavailable: unlisted = [],
		} = await getOpenAiToolsForMcp(servers, {
			signal: abortSignal,
		});
		// An MCP tool that collides with a builtin name is dropped: dispatch checks
		// builtins first, so the MCP twin would be advertised but unreachable.
		const builtinNames = new Set(builtinTools.map((tool) => tool.name));
		const collisions = mcpTools.filter((tool) => builtinNames.has(tool.function.name));
		if (collisions.length > 0) {
			logger.warn(
				{ dropped: collisions.map((tool) => tool.function.name) },
				"[mcp] dropped MCP tools shadowed by builtin tools"
			);
		}
		// The Hub tools whose real interface is a grammar in prose misfire the
		// same way whoever is calling them. See mcp/schemaRepair.ts for what the
		// traces showed.
		const shapedMcpTools = withRepairedToolSchemas(mcpTools, mapping, servers);
		// Cheapest first: a repeat of a call that already failed the same way,
		// then arguments that cannot satisfy the tool's own schema.
		const guard = [repeatedCallGuard, createSchemaPreflightGuard(mapping)].reduce(composeGuards);
		const oaTools = [
			...builtinTools.map((tool) => tool.definition),
			...shapedMcpTools.filter((tool) => !builtinNames.has(tool.function.name)),
		];
		let advertisedToolNames = oaTools.map((tool) => tool.function.name);
		// The note about PDFs the user edited names the tool of this turn that reads them.
		const readsPdf = [
			...(documentCapabilities?.formats.pdf?.outline ? [DOC_OUTLINE_TOOL_NAME] : []),
			...(documentCapabilities?.formats.pdf?.read ? [DOC_READ_TOOL_NAME] : []),
			DOC_EXTRACT_TOOL_NAME,
			LOOK_DOC_TOOL_NAME,
		].find((name) => builtinNames.has(name));
		const pdfEdits = await pdfEditsNote?.(readsPdf ?? null);
		const appEdits = await appEditsNote?.(builtinNames);
		const turnContext =
			[givenTurnContext, pdfEdits, appEdits].filter(Boolean).join("\n\n") || undefined;
		// What the model reads of the managed Playwright server's page text (ADR 0144 section 5):
		// old snapshots replaced by a note, a huge one cut. A pure function of the messages, applied
		// to every request, so a later turn's rebuilt history gets the same prefix; what is stored,
		// shown and parsed (downloads, the gate's refs) stays whole. `mapping` and `servers` are
		// appended to as connectors load, so the lookup is made per call.
		const forModel = (messages: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] =>
			trimPlaywrightPageText(messages, playwrightToolOf(mapping, servers));
		// The turn's connectors, loaded on demand. It changes `servers`, `mapping`, `oaTools` and
		// `shapedMcpTools` in place, appending, so the request's start does not change.
		connectorRuntime = createConnectorRuntime({
			connectors: turnConnectors,
			blocked: turnMcp?.blocked ?? [],
			loadedKeys: turnMcp?.loadedKeys ?? [],
			servers,
			mapping,
			tools: oaTools,
			mcpTools: shapedMcpTools,
			builtinNames,
			prepare: prepareServers,
			list: (list) => getOpenAiToolsForMcp(list, { signal: abortSignal }),
			repair: withRepairedToolSchemas,
			persist: async (keys) => {
				await collections.conversations.updateOne(
					{ _id: conv._id },
					{ $addToSet: { loadedConnectors: { $each: keys } } }
				);
				conv.loadedConnectors = [...new Set([...(conv.loadedConnectors ?? []), ...keys])];
			},
			onLoaded: () => {
				advertisedToolNames = oaTools.map((tool) => tool.function.name);
				logToolDefinitionSize("after load_tools");
			},
		});
		// How big the tool definitions are, so a deployment can see what loading on demand saves
		// (characters, and a rough token count of one per four characters).
		const logToolDefinitionSize = (when: string) => {
			const chars = JSON.stringify(oaTools).length;
			logger.info(
				{
					when,
					toolCount: oaTools.length,
					toolDefinitionChars: chars,
					toolDefinitionTokensEstimate: Math.ceil(chars / 4),
					catalogueCount: turnConnectors.filter((c) => !c.alwaysLoaded).length,
					loadedConnectors: connectorRuntime?.loadedKeys().length ?? 0,
				},
				"[mcp] tool definition size"
			);
		};
		logToolDefinitionSize("turn start");
		try {
			logger.info(
				{ toolCount: oaTools.length, toolNames: oaTools.map((t) => t.function.name) },
				"[mcp] openai tool defs built"
			);
		} catch {}
		if (oaTools.length === 0) {
			logger.warn({}, "[mcp] zero tools available after listing; skipping MCP flow");
			return "not_applicable";
		}

		const { OpenAI } = await import("openai");

		// Capture provider header (x-inference-provider) from the upstream OpenAI-compatible server.
		let providerHeader: string | undefined;
		const captureProviderFetch = async (
			input: RequestInfo | URL,
			init?: RequestInit
		): Promise<Response> => {
			const res = await gatewayFetch(input, withoutContentLength(init));
			const p = res.headers.get("x-inference-provider");
			if (p && !providerHeader) providerHeader = p;
			return res;
		};

		const openai = new OpenAI({
			apiKey: appConfig.OPENAI_API_KEY || "sk-",
			baseURL: appConfig.OPENAI_BASE_URL,
			// The wait for response headers; the idle watchdog covers the stream after.
			timeout: streamIdleTimeoutMs(),
			fetch: guardReasoningEffort(captureProviderFetch),
			defaultHeaders: {
				// Which group pays, when the person chose one (ADR 0061). The
				// gateway bills the tool loop's completions like any other, so
				// leaving this off would silently bill the default.
				...billToHeader(locals?.billingOrganization),
				// Asks the gateway for the redaction summary and the hidden values,
				// reported on each call's usage chunk.
				...redactionRequestHeaders(),
				// Labels each call with the turn, so its cost can be read once the
				// gateway has settled it (turnCost.ts).
				...turnTagHeader(messageId, conv._id),
				// Keeps the chat on one target of a routed alias. Sub-agents share this
				// client and name their own session over it (subAgentPolicy.ts).
				...sessionHeader(conv._id),
			},
		});
		// Numbers for the answer's info dot, summed over every call of this turn.
		const turnStats = new TurnStatsCollector({
			model: model.displayName,
			hiddenText: hiddenAdminInstructions(),
		});

		const mmEnabled = forceMultimodal ?? model.multimodal;
		logger.info(
			{
				model: model.id ?? model.name,
				mmEnabled,
				toolCount: oaTools.length,
				hasUserToken: Boolean(locals?.token),
			},
			"[mcp] starting completion with tools"
		);
		// Whether this model may be sent reasoning_content at all: the per-user
		// override wins in both directions, else the model's policy decides — on
		// by default, off only for a blocklisted family (see reasoningPolicy.ts).
		//
		// Governs the in-loop echo below as well as cross-turn replay, because
		// emitting reasoning and accepting it back are different things: at least
		// one provider rejects the field outright rather than ignoring it.
		//
		//   HTTP 400 messages.2.assistant.reasoning_content: property
		//   'messages.2.assistant.reasoning_content' is unsupported
		//
		// Nothing is invented by defaulting on — reasoning is only echoed when
		// the model actually produced it, so a non-reasoning model is unaffected
		// either way.
		const mayEchoReasoning = reasoningOverride ?? model.preservesReasoning !== false;

		// Hoisted above the message prep so the history budget can reserve the
		// reply allowance this request will actually ask for.
		const parameters = {
			...model.parameters,
		} as Record<string, unknown>;
		const maxTokens =
			(parameters?.max_tokens as number | undefined) ??
			(parameters?.max_new_tokens as number | undefined) ??
			(parameters?.max_completion_tokens as number | undefined);
		const targetContextLength = model.contextLength;

		const userTimezone = locals?.timezone;
		const historyStats = { flattened: false };
		let messagesOpenAI: ChatCompletionMessageParam[] = await prepareMessagesWithFiles(
			messages,
			imageProcessor,
			mmEnabled,
			{
				imageBudget: { bytes: imageTotalBytes, historyProcessor, stats: imageStats },
				historyStats,
				historyFits,
				replayToolHistory: true,
				attachReasoning: mayEchoReasoning,
				// The model serving THIS turn: gates reasoning_content to only
				// replay onto its own producer. Tool schemas are prepended after
				// this returns, which is part of what CONTEXT_RESERVE_TOKENS
				// holds back.
				currentProducerModel: model.id ?? model.name,
				contextLengthTokens: targetContextLength,
				maxOutputTokens: maxTokens,
				timezone: userTimezone,
				// The exact time rides on the latest user message, not in the system prompt.
				now: new Date(),
				turnContext,
				codeToolOffered: oaTools.some((tool) => tool.function.name === EXECUTE_CODE_TOOL_NAME),
				delegateToolOffered: oaTools.some((tool) => tool.function.name === DELEGATE_TOOL_NAME),
				viewImageToolOffered: oaTools.some((tool) => tool.function.name === VIEW_IMAGE_TOOL_NAME),
				// Past artifact operations as one-line notes, the current versions at the tail.
				...(artifactsEnabled
					? {
							artifactHistory: {
								mode: artifactsMode,
								pruned: new Set(conv.prunedArtifactVersions ?? []),
							},
						}
					: {}),
			}
		);
		// The provider's count of this turn says how large the whole conversation is (compaction).
		if (!historyStats.flattened) turnStats.trackContext();
		const toolPreprompt = buildToolPreprompt(oaTools, userTimezone, builtinTools, {
			artifacts: artifactsEnabled && artifactsMode === "tags",
			artifactsMode,
			fileRefs: true,
		});
		const prepromptPieces: string[] = [];
		// The administrator's instructions are the first thing the model reads,
		// ahead of the tool contract, and stable between turns. `preprompt` carries
		// the same block at its start (the tool-free path uses it there), so take
		// it off that copy rather than send it twice.
		let userPreprompt = preprompt;
		if (adminInstructions?.trim()) {
			prepromptPieces.push(adminInstructions.trim());
			if (typeof userPreprompt === "string" && userPreprompt.startsWith(adminInstructions)) {
				userPreprompt = userPreprompt.slice(adminInstructions.length).replace(/^\s+/, "");
			}
		}
		// Fixed text after the administrator's block: tool output is data (untrusted.ts).
		prepromptPieces.push(UNTRUSTED_SYSTEM_LINE);
		if (toolPreprompt.trim().length > 0) {
			prepromptPieces.push(toolPreprompt);
		}
		// One line for each connector the assistant can load (ADR 0104).
		const catalogNotice = connectorCatalogNotice(turnConnectors);
		if (catalogNotice) prepromptPieces.push(catalogNotice);
		// The user's browser, when this turn has one loaded (ADR 0144): said once, plainly, so a request
		// to look at or do something on a site leads to browser_* calls with no coaxing.
		const browserServer = servers.find((s) => isPlaywrightConfig(s));
		if (browserServer) {
			prepromptPieces.push(
				`BROWSER: the user has a browser on their computer ("${browserServer.name}"). When they ask you to look something up on a website, open a page, read it or do something there, use its browser_* tools (start with browser_navigate, then browser_snapshot) instead of answering from memory; they are asked before anything that commits. Use browser_evaluate only to read or compute from the page; act on the page through clicks, typing, selects and uploads (the actions the user approves), never through a script.`
			);
		} else {
			const off = turnMcp?.blocked?.some(
				(b) => b.reason === "switched off" && isPlaywrightConnectorId(b.key)
			);
			if (off) {
				prepromptPieces.push(
					'BROWSER: the user\'s browser is connected, but it is switched off for chats, so you cannot use it. If they ask for something that needs it, do not say that there is no browser: tell them to turn on "Use in my chats" on its card under Resources, Local connectors, then ask again. Otherwise do not mention it.'
				);
			}
		}
		if (typeof userPreprompt === "string" && userPreprompt.trim().length > 0) {
			prepromptPieces.push(userPreprompt);
		}
		// Connectors left out before the turn (no credential) and those whose
		// listing failed just now, deduplicated by name. After the prompts above:
		// it changes from turn to turn, so everything before it stays a stable prefix.
		const notLoaded = new Map<string, { name: string; reason: string }>();
		const requestUnavailable = turnMcp?.unavailable ?? [];
		for (const entry of [...requestUnavailable, ...unlisted]) notLoaded.set(entry.name, entry);
		const unavailableNotice = unavailableConnectorsNotice([...notLoaded.values()]);
		if (unavailableNotice) {
			logger.info({ unavailable: [...notLoaded.keys()] }, "[mcp] connectors unavailable this turn");
			prepromptPieces.push(unavailableNotice);
		}
		const mergedPreprompt = prepromptPieces.join("\n\n");
		// For the check of the answer's links. The list by reference: tools loaded later appear in it.
		givenTexts?.push(mergedPreprompt, oaTools);
		const hasSystemMessage = messagesOpenAI.length > 0 && messagesOpenAI[0]?.role === "system";
		if (hasSystemMessage) {
			if (mergedPreprompt.length > 0) {
				const existing = messagesOpenAI[0].content ?? "";
				const existingText = typeof existing === "string" ? existing : "";
				messagesOpenAI[0].content = mergedPreprompt + (existingText ? "\n\n" + existingText : "");
			}
		} else if (mergedPreprompt.length > 0) {
			messagesOpenAI = [{ role: "system", content: mergedPreprompt }, ...messagesOpenAI];
		}

		// Tail-injected once per turn; within the turn, freshness travels in the tool
		// results. Gated on the tool being offered so a stale plan can't tell the model
		// to call a tool it doesn't have.
		if (conv.plan && builtinTools.some((tool) => tool.name === PLAN_TOOL_NAME)) {
			messagesOpenAI = injectPlanState(messagesOpenAI, conv.plan);
		}

		// Work around servers that reject `system` role
		if (
			typeof appConfig.OPENAI_BASE_URL === "string" &&
			appConfig.OPENAI_BASE_URL.length > 0 &&
			(appConfig.OPENAI_BASE_URL.includes("hf.space") ||
				appConfig.OPENAI_BASE_URL.includes("gradio.app")) &&
			messagesOpenAI[0]?.role === "system"
		) {
			messagesOpenAI[0] = { ...messagesOpenAI[0], role: "user" };
		}

		const stopSequences =
			typeof parameters?.stop === "string"
				? parameters.stop
				: Array.isArray(parameters?.stop)
					? (parameters.stop as string[])
					: undefined;

		const modelId = model.id ?? model.name;

		const completionBase: TurnCompletionBase = {
			model: modelId,
			stream: true,
			temperature: typeof parameters?.temperature === "number" ? parameters.temperature : undefined,
			top_p: typeof parameters?.top_p === "number" ? parameters.top_p : undefined,
			frequency_penalty:
				typeof parameters?.frequency_penalty === "number"
					? parameters.frequency_penalty
					: typeof parameters?.repetition_penalty === "number"
						? parameters.repetition_penalty
						: undefined,
			presence_penalty:
				typeof parameters?.presence_penalty === "number" ? parameters.presence_penalty : undefined,
			stop: stopSequences,
			max_tokens: typeof maxTokens === "number" ? maxTokens : undefined,
			tools: oaTools,
			tool_choice: "auto",
			// The SDK types only the levels OpenAI knows; the wire guard (reasoningEffort.ts) owns what a model takes.
			...(reasoningEffort ? { reasoning_effort: reasoningEffort as SdkEffort } : {}),
		};

		// Sub-agent builtins run nested tool loops and need the request plumbing
		// this turn resolved — client, sampling params, the listed MCP tools —
		// which only exists here. Their definitions and enablement stay in
		// builtinTools/; only the runtime binding lives at the call site, and it
		// is the same binding for all of them.
		// A turn whose caller keeps no clock of its own still leaves sub-agents' time out of
		// the tool phase's limit.
		const subAgentTime = givenSubAgentTime ?? createSubAgentTime();
		// A long sub-agent can outlast the token the turn started with (`utils/freshAuth.ts`).
		const appSession = isAppSessionId(locals?.sessionId ?? "") ? locals?.sessionId : undefined;
		const refreshAuth =
			appConfig.USE_USER_TOKEN && locals?.token && locals.user?._id
				? createRefreshAuth(locals.user._id, appSession ? { appSession } : {})
				: undefined;
		const nestedAgentDeps = {
			openai,
			subAgentTime,
			...(messageId
				? { wouldMakeWay: () => wouldMakeWay(conv._id, messageId, { locals, ip }) }
				: {}),
			...(refreshAuth ? { refreshAuth } : {}),
			...(appSession ? { appSession } : {}),
			completionBase,
			// Every sub-agent model call reports here, so the turn's tokens count them.
			reportUsage: (report: CallReport) => turnStats.reportSubAgent(report),
			requestHeaders: {
				"ChatUI-Conversation-ID": conv._id.toString(),
				// Like the main model's calls: a sub-agent's spend belongs to this turn and to the
				// same billing group (browse, delegates, the sandbox and the rest all use these).
				...billToHeader(locals?.billingOrganization),
				...turnTagHeader(messageId, conv._id),
				...(appConfig.USE_USER_TOKEN && locals?.token
					? { Authorization: `Bearer ${locals.token}` }
					: {}),
			},
			servers,
			mapping,
			// A sub-agent that may call `load_tools` loads for the whole conversation.
			connectors: connectorRuntime,
			// Repaired, not raw: the sandbox sub-agent is the heaviest caller of the
			// hf_sandbox_* grammar these rewrites exist for.
			mcpTools: shapedMcpTools,
			hostBuiltinTools: builtinTools,
			contextLengthTokens: targetContextLength,
			// A sub-agent uses what this conversation already approved. For the rest it pauses and asks
			// through this turn's card, which parks (ADR 0147); a scheduled run has nobody to ask, so
			// there it is refused.
			// What the user asked, for the reviewer of a helper's calls (ADR 0156).
			reviewUserMessages,
			toolApproval: {
				policy: gatePolicy,
				approvedTools,
				relay: gatePolicy === "manual" && !locals?.scheduledRun,
				...(toolReviewer ? { reviewer: toolReviewer } : {}),
				...(locals?.scheduledRun && !locals.scheduledRun.parkApprovals ? { unattended: true } : {}),
			},
			// A delegate of this turn shares the turn's hold on the browser: it is not another task.
			browserLeases,
		};
		const nestedAgentNames = new Set<string>();
		for (const tool of builtinTools) {
			if (isNestedAgentTool(tool)) {
				tool.bind(nestedAgentDeps);
				nestedAgentNames.add(tool.name);
			}
		}

		// A turn resumed after the person answered a helper's approval: the helpers carry on first,
		// and their results are written to the turn before the model is asked anything.
		if (resumeSubAgentsOnly) {
			if (messageId) {
				yield* resumeAnsweredSubAgents({
					conversationId: conv._id,
					messageId,
					generationId,
					sessionId: locals?.sessionId,
					tools: builtinTools,
					abortSignal,
				});
			}
			return "completed";
		}

		return yield* runAgentLoop(
			buildTurnPolicy({
				openai,
				completionBase,
				messages: messagesOpenAI,
				modelId: model.id ?? model.name,
				mayEchoReasoning,
				contextLength: targetContextLength,
				maxTokens: typeof maxTokens === "number" ? maxTokens : undefined,
				artifactsMode,
				forModel,
				conversationId: conv._id,
				generationId,
				messageId,
				locals,
				subAgentTime,
				...(refreshAuth ? { refreshAuth } : {}),
				abortSignal,
				checkAborted,
				turnStats,
				providerHeader: () => providerHeader,
				onOutput: () => {
					producedOutput = true;
				},
				pictureState,
				oaTools,
				advertisedToolNames: () => advertisedToolNames,
				builtinTools,
				mapping,
				servers,
				connectorRuntime,
				agentToolsWhy,
				clientAbilities,
				nestedAgentNames,
				guard,
				toolBlocker,
				resolveFileRef,
				imageProcessor,
				historyProcessor,
				imageTotalBytes,
				imageStats,
				browserLeases,
				gatePolicy,
				approvedTools,
				toolReviewer,
				reviewRun,
				allowedFetchUrls,
				listedPictures,
				askBeforeImages: Boolean(imageGeneration?.askFirst),
				// A resumed scheduled or woken turn, as for `noDeletes` above.
				...(locals?.forSchedule ? { startedByNobody: true } : {}),
				ip,
				resumed,
				...(onMadeWay ? { onMadeWay } : {}),
			})
		);
	} catch (err) {
		const msg = String(err ?? "");
		const isAbort =
			(abortSignal && abortSignal.aborted) ||
			msg.includes("AbortError") ||
			msg.includes("APIUserAbortError") ||
			msg.includes("Request was aborted");
		if (isAbort) {
			// Expected on user stop; keep logs quiet and do not treat as error
			logger.debug({}, "[mcp] aborted by user");
			return "aborted";
		}
		// Swallowing this into "not_applicable" would tell the caller MCP never ran, and
		// it would answer the question again with no tools — discarding the tool work
		// already streamed to the user. Only a failure before anything was shown is
		// recoverable that way.
		// A silent model is not "MCP did not apply": the no-tools fallback would wait on the same
		// silent model again, so say what happened. (Before this, a round that only wrote tool-call
		// arguments counted as no output and its idle timeout vanished into the fallback.)
		if (producedOutput || err instanceof StreamIdleError) throw err;
		logger.warn({ err: msg }, "[mcp] flow failed before any output; falling back");
	}
	// Note: pooled MCP clients are shared across concurrent requests, so they must NOT be
	// closed here — that rejects other turns' in-flight tool calls with "-32000 Connection
	// closed". Idle clients are reclaimed by the pool's sweeper instead (see clientPool.ts).

	return "not_applicable";
}

/**
 * The schedule this turn is a scheduled run of, and whether it may make schedules (not in Ask
 * mode, nor when a run made its schedule). Undefined for any other turn, and for a schedule deleted meanwhile.
 */
async function ownScheduleOf(
	locals: App.Locals | undefined
): Promise<{ id: string; mayCreate: boolean } | undefined> {
	const id = locals?.scheduledRun?.scheduleId;
	if (!id || !locals?.user || !schedulesEnabled()) return undefined;
	const own = await getSchedule(locals.user._id, id).catch(() => null);
	if (!own) return undefined;
	const by = own.createdBy;
	// An Ask run would only be refused it: nobody is there to confirm.
	const allowed = locals.scheduledRun?.permissionMode === "allow";
	return { id, mayCreate: allowed && !(by && by.kind !== "person" && by.byRunOf) };
}
