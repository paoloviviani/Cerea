import { usageEnabled } from "#lib/server/usage/enabled.ts";
import { resolveImageModel } from "#lib/server/imageGeneration.ts";
import {
	resolveLiveTranscriptionModel,
	resolveTranscriptionModel,
} from "#lib/server/transcription.ts";
import { loginEnabled, OIDConfig } from "#lib/server/auth.ts";
import { knowledgeEnabled } from "#lib/server/knowledgeEnabled.ts";
import { sharingEnabled } from "#lib/server/sharing/settings.ts";
import { memoryEnabled } from "#lib/server/memoryEnabled.ts";
import { delegationEnabled } from "#lib/server/delegation.ts";
import { codeAgentsAllowedFor, consoleAllowedFor } from "#lib/server/codeEnabled.ts";
import { machineClientId, machineFlow } from "#lib/server/code/machineAuth.ts";
import type { FeatureFlags } from "#lib/server/api/types.ts";
import { dictationMode, dictationOffersFor } from "#lib/server/dictation.ts";
import { codeRunTimeoutMs } from "#lib/server/codeRunLimit.ts";
import {
	chatFencesRun,
	executionBackend,
	serverExecutionConfigured,
} from "#lib/server/codeExecution/backend.ts";
import { getChatToolAutoConfig, secondOptionOf } from "#lib/server/review/chatTools.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/** How a read that can fail is made. `otherwise` stands for one the caller lets fail. */
export type FlagRead = <T>(name: string, read: () => Promise<T>, otherwise: T) => Promise<T>;

/**
 * What is on for this caller: the answer of `/api/v2/feature-flags`, also read by `/api/v3/me`.
 * Without `guard`, a failed read fails the whole answer.
 */
export async function featureFlagsFor(
	locals: App.Locals,
	guard: FlagRead = (_name, read) => read()
): Promise<FeatureFlags> {
	// The task model the settings page shows: the live TASK_MODEL value (matched by
	// id in the shared catalogue) wins over the startup-resolved task model, so it
	// stays correct when TASK_MODEL changes via the config manager. Not necessarily
	// the model that titles a chat: that is chosen per user (`titleModelFor`).
	// With LLM_SUMMARIZATION off, report none.
	let taskModelId: string | null = null;
	const configuredTaskModel = appConfig.TASK_MODEL;
	if (appConfig.LLM_SUMMARIZATION && configuredTaskModel?.trim()) {
		try {
			const { models, taskModel } = await import("#lib/server/models.ts");
			taskModelId = (models.find((m) => m.id === configuredTaskModel) ?? taskModel)?.id ?? null;
		} catch {
			taskModelId = null;
		}
	}

	// One catalogue probe per request, with a short deadline; a slow or failing
	// gateway means "no model", so the audio features stay off rather than the
	// page waiting on them.
	// The two catalogue probes run side by side; the image one backs the "Create an image" item.
	const token = locals.token;
	const [transcriptionModel, imageModel, liveModel] = token
		? await Promise.all([
				guard("transcription", () => resolveTranscriptionModel(token).then((r) => r.model), null),
				guard("image_generation", () => resolveImageModel(token).then((r) => r.model), null),
				resolveLiveTranscriptionModel(token).catch(() => null),
			])
		: [null, null, null];
	const offers = dictationOffersFor(Boolean(transcriptionModel));

	return {
		loginEnabled,
		isAdmin: locals.isAdmin,
		// Per user: the recorder is on offer and there is something to transcribe with.
		transcriptionEnabled: offers.recorder,
		// Per user: that model has a native live mode, so the microphone streams into the composer.
		transcriptionLive: offers.recorder && Boolean(liveModel),
		dictationMode: dictationMode(),
		// The browser's dictation button (old values keep their old behaviour).
		dictationBrowser: offers.browser,
		// Per user: audio files are offered when a transcription model resolves.
		audioAttachments: Boolean(transcriptionModel),
		// Per user: image generation is offered when an image model resolves for them.
		imageGeneration: Boolean(imageModel),
		taskModelId,
		pyodidePyPiInstallAllowed: !appConfig.CHAT_PYODIDE_PYPI_DISABLED,
		chatSecondOption: secondOptionOf(await getChatToolAutoConfig()),
		codeRunTimeoutSeconds: Math.round(codeRunTimeoutMs() / 1000),
		// The model's code runs in the server sandbox, which never installs packages: the PyPI setting
		// only concerns the browser runner, so the settings page hides it.
		modelCodeOnServer: serverExecutionConfigured(),
		// The page's own execution (Run buttons, fences) is the browser's whenever code is on at all:
		// the server backend only changes where the model's `execute_code` tool runs.
		codeExecution: executionBackend().kind === "off" ? "off" : "browser",
		// Python fences in chat messages (auto-run, Run button) run only where the browser is the
		// backend and `execute_code` is not offered; elsewhere they are only shown. The same
		// derivation tells the model in the system prompt.
		codeFencesRun: chatFencesRun(),
		// Also requires a configured gateway (mirrored in pystinoProvider.ts's
		// own isEnabled): a flag with no OPENAI_BASE_URL would show a tab whose
		// only provider can never answer.
		usageEnabled: usageEnabled(),
		knowledgeEnabled: knowledgeEnabled(),
		memoryEnabled: memoryEnabled(),
		delegationEnabled: delegationEnabled(),
		artifactSharingEnabled: await guard("artifact_sharing", sharingEnabled, false),
		// A deployment fact, not a product toggle: the gateway profiles
		// serve /console on this origin and the admin panel may link to it;
		// the standalone profiles do not (satellite's console is central's,
		// generic has none).
		// And per person (Pystino's `console` capability): a user whose groups
		// withhold the console gets no link to it, anywhere. Admins always have it.
		consoleEnabled:
			appConfig.CHAT_CONSOLE_ENABLED &&
			(await guard("console", () => consoleAllowedFor(locals), false)),
		// Per person (ADR 0096), not a deployment fact: the client's only
		// source for the sidebar's agent parts (the universal layout load
		// spreads feature-flags over the layout data), so the deployment-wide
		// `codeAgentsEnabled()` here would show every chat-only person a
		// switch whose every use 404s. The same awaited /v1/me check the
		// layout's server load makes — one gateway call a minute per session,
		// shared through the cache.
		codeAgentsEnabled: await guard("agents", () => codeAgentsAllowedFor(locals), false),
		codeOidcIssuerUrl: OIDConfig.PROVIDER_URL,
		codeOidcClientId: machineClientId(),
		codeMachineFlow: machineFlow(),
		// No fallback here on purpose (§12): the browser-origin fallback only
		// makes sense client-side, where "the browser's own origin" is a
		// meaningful default; guessing at a gateway address server-side would
		// be a claim about infrastructure this endpoint has no way to check.
		codeGatewayOrigin: appConfig.CODE_GATEWAY_ORIGIN?.trim() || "",
	} satisfies FeatureFlags;
}
