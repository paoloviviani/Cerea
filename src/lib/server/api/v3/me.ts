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
import { canCreateFormat, isDocumentsConfigured } from "#lib/server/documents/client.ts";
import { isDiagramRendererConfigured } from "#lib/server/documents/mermaidRender.ts";
import { editorLooksUp } from "#lib/server/euroOffice/health.ts";
import { featureFlagsFor } from "#lib/server/featureFlags.ts";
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

export async function apiFeatures(locals: App.Locals): Promise<Record<string, boolean>> {
	const [flags, webSearch, localConnectors] = await Promise.all([
		featureFlagsFor(locals),
		locals.token
			? resolveWebSearchFor(locals.token).then(
					(r) => r.available === true,
					() => false
				)
			: false,
		localConnectorsEnabled() ? localConnectorsAccessFor(locals).then((a) => a === "ok") : false,
	]);
	const agents = flags.codeAgentsEnabled;
	return {
		transcription: flags.transcriptionEnabled,
		liveTranscription: flags.transcriptionLive,
		// The administrator allows the device's own dictation.
		deviceDictation: flags.dictationBrowser,
		audioAttachments: flags.audioAttachments,
		imageGeneration: flags.imageGeneration,
		webSearch,
		knowledge: flags.knowledgeEnabled,
		memory: flags.memoryEnabled,
		delegation: flags.delegationEnabled,
		artifactSharing: flags.artifactSharingEnabled,
		usage: flags.usageEnabled,
		backgroundTasks: backgroundTasksEnabled(),
		// `always-allow` lets a reviewer decide instead of allowing every call.
		toolApprovalAuto: flags.chatSecondOption === "auto",
		// The model can run code at all; `serverPython` says where.
		codeExecution: executionBackend().kind !== "off",
		// The model is told that Python blocks in its reply are run by the client.
		runnableCodeBlocks: flags.codeFencesRun,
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
		officeEditor: editorLooksUp(),
		// The model's code runs on the server, so a client needs no Python of its own.
		serverPython: executionBackend().kind === "server",
		// The server draws Office files as PDF.
		serverPreviews: isGotenbergEnabled(),
		// The server draws Mermaid diagrams as pictures.
		serverDiagrams: isDiagramRendererConfigured(),
		// What the server can make of a deck, a table or a document.
		slidesPdf: await slidesPdfAvailable(),
		slidesPptx: await canCreateFormat("pptx"),
		tableXlsx: await canCreateFormat("xlsx"),
		documentWord: isDocumentsConfigured(),
		documentPdf: isGotenbergEnabled() || isDocumentsConfigured(),
	};
}
