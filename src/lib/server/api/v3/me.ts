/**
 * The limits and features of `GET /api/v3/me`, read from the same places the web interface reads:
 * `featureFlagsFor` (`/api/v2/feature-flags`) and the switches the root layout load asks.
 */
import {
	MAX_ATTACHMENT_BYTES,
	MAX_AUDIO_ATTACHMENT_BYTES,
	MAX_MESSAGE_ATTACHMENTS_BYTES,
} from "#lib/constants/mime.ts";
import { backgroundTasksEnabled } from "#lib/server/backgroundTasks/limits.ts";
import { browserEnabled } from "#lib/server/browser/settings.ts";
import { codeRunTimeoutMs } from "#lib/server/codeRunLimit.ts";
import { executionBackend } from "#lib/server/codeExecution/backend.ts";
import {
	codeFilesEnabled,
	codeFileWriteEnabled,
	codeSchedulesEnabled,
	codeTerminalEnabled,
	localConnectorsAccessFor,
	localConnectorsEnabled,
} from "#lib/server/codeEnabled.ts";
import { ownModelsAllowed } from "#lib/server/code/ownModels.ts";
import { canCreateFormat, isDocumentsConfigured } from "#lib/server/documents/client.ts";
import { isDiagramRendererConfigured } from "#lib/server/documents/mermaidRender.ts";
import { editorLooksUp } from "#lib/server/euroOffice/health.ts";
import { consoleEnabledFor, featureFlagsFor } from "#lib/server/featureFlags.ts";
import { gatewaySessionCheck } from "#lib/server/gatewaySession.ts";
import { issuerFor } from "#lib/server/api/v3/signIn.ts";
import { logger } from "#lib/server/logger.ts";
import { MAX_UPLOAD_BYTES } from "#lib/server/knowledge/service.ts";
import { appsMode } from "#lib/server/mcp/appsMode.ts";
import { isGotenbergEnabled } from "#lib/server/office/gotenberg.ts";
import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import { slidesPdfAvailable } from "#lib/server/slides/exports.ts";
import { TRANSCRIPTION_MAX_BYTES } from "#lib/server/transcription.ts";
import { usageLimits } from "#lib/server/usageLimits.ts";
import { resolveWebSearchFor } from "#lib/server/webSearch/config.ts";

export function apiLimits() {
	return {
		maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
		maxAudioAttachmentBytes: MAX_AUDIO_ATTACHMENT_BYTES,
		maxMessageAttachmentsBytes: MAX_MESSAGE_ATTACHMENTS_BYTES,
		maxDocumentBytes: MAX_UPLOAD_BYTES,
		messagesPerMinute: usageLimits?.messagesPerMinute || null,
		maxTranscriptionBytes: TRANSCRIPTION_MAX_BYTES,
		codeRunTimeoutSeconds: Math.round(codeRunTimeoutMs() / 1000),
	};
}

/** One part that cannot be read is off, and takes none of the others with it. */
async function part<T>(name: string, read: () => T | Promise<T>, otherwise: T): Promise<T> {
	try {
		return await read();
	} catch (err) {
		logger.warn({ err, part: name }, "me_feature_unreadable");
		return otherwise;
	}
}

/**
 * Whether the gateway calls this user an administrator, to draw a link and nothing else. Not a
 * permission: an app's token never has administrator rights (ADR 0169), and `callerIdentity`
 * (`admin.ts`), which every admin route asks, keeps saying so. The answer is the session check's,
 * which signing the request in has just cached, so this asks the gateway nothing more. A gateway
 * that cannot be asked is a no.
 */
async function listedAsAdministrator(locals: App.Locals): Promise<boolean> {
	if (!locals.token) return false;
	const outcome = await gatewaySessionCheck(locals.sessionId, locals.token);
	return outcome?.kind === "valid" && outcome.isAdmin;
}

/** The pages of this server that an app opens in the user's browser; null where it shows no link. */
export async function apiWebPages(locals: App.Locals, requestOrigin: string) {
	// The public origin and the base path.
	const root = issuerFor(requestOrigin);
	const [administrator, hasConsole] = await Promise.all([
		part("web_administration", () => listedAsAdministrator(locals), false),
		consoleEnabledFor(locals, part),
	]);
	return {
		administration: administrator ? `${root}/admin` : null,
		// Same origin, not under the base path, as the web's menu links it.
		console: hasConsole ? `${new URL(root).origin}/console` : null,
	};
}

export async function apiFeatures(locals: App.Locals): Promise<Record<string, boolean>> {
	const [flags, ownModels, webSearch, localConnectors, slidesPdf, slidesPptx, tableXlsx] =
		await Promise.all([
			// Each of its reads is guarded, so that one failing turns off only its own flag.
			featureFlagsFor(locals, part),
			part("own_models", ownModelsAllowed, false),
			locals.token
				? resolveWebSearchFor(locals.token).then(
						(r) => r.available === true,
						() => false
					)
				: false,
			part(
				"local_connectors",
				async () => localConnectorsEnabled() && (await localConnectorsAccessFor(locals)) === "ok",
				false
			),
			part("slides_pdf", slidesPdfAvailable, false),
			part("slides_pptx", () => canCreateFormat("pptx"), false),
			part("table_xlsx", () => canCreateFormat("xlsx"), false),
		]);
	const agents = flags.codeAgentsEnabled === true;
	return {
		transcription: flags.transcriptionEnabled === true,
		liveTranscription: flags.transcriptionLive === true,
		// The administrator allows the device's own dictation.
		deviceDictation: flags.dictationBrowser === true,
		audioAttachments: flags.audioAttachments === true,
		imageGeneration: flags.imageGeneration === true,
		webSearch,
		knowledge: flags.knowledgeEnabled === true,
		memory: flags.memoryEnabled === true,
		delegation: flags.delegationEnabled === true,
		artifactSharing: flags.artifactSharingEnabled === true,
		usage: flags.usageEnabled === true,
		backgroundTasks: backgroundTasksEnabled(),
		// `always-allow` lets a reviewer decide instead of allowing every call.
		toolApprovalAuto: flags.chatSecondOption === "auto",
		// The model can run code at all; `serverPython` says where.
		codeExecution: executionBackend().kind !== "off",
		// The model is told that Python blocks in its reply are run by the client.
		runnableCodeBlocks: flags.codeFencesRun === true,
		schedules: Boolean(locals.user) && schedulesEnabled(),
		localConnectors,
		browser: browserEnabled(),
		// Tools' results may carry a page to show (`app`).
		mcpApps: appsMode() !== "off",
		agents,
		agentFiles: agents && codeFilesEnabled(),
		agentFileWrite: agents && codeFileWriteEnabled(),
		agentTerminal: agents && codeTerminalEnabled(),
		agentSchedules: agents && codeSchedulesEnabled(),
		// The administrator allows agents to use models outside Pystino.
		agentOwnModels: agents && ownModels,
		officeEditor: editorLooksUp(),
		// The model's code runs on the server, so a client needs no Python of its own.
		serverPython: executionBackend().kind === "server",
		// The server draws Office files as PDF.
		serverPreviews: isGotenbergEnabled(),
		// The server draws Mermaid diagrams as pictures.
		serverDiagrams: isDiagramRendererConfigured(),
		// What the server can make of a deck, a table or a document.
		slidesPdf,
		slidesPptx,
		tableXlsx,
		documentWord: isDocumentsConfigured(),
		documentPdf: isGotenbergEnabled() || isDocumentsConfigured(),
	};
}
