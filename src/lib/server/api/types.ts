import type { BackendModel } from "$lib/server/models";

// List shape: intentionally excludes `providers` (~60KB across all models) and
// `parameters` — no list consumer reads them, and the whole list is SSR-inlined
// into every page. They are served by the per-model detail endpoint instead.
export type GETModelsResponse = Array<{
	id: string;
	name: string;
	websiteUrl?: string;
	modelUrl?: string;
	datasetName?: string;
	datasetUrl?: string;
	displayName: string;
	description?: string;
	logoUrl?: string;
	promptExamples?: { title: string; prompt: string }[];
	preprompt?: string;
	multimodal: boolean;
	multimodalAcceptedMimetypes?: string[];
	supportsTools: boolean;
	supportsReasoning: boolean;
	/** The thinking levels the model accepts (gateway-declared); absent = unknown. */
	reasoningEfforts?: string[];
	supportsArtifacts: boolean;
	unlisted: boolean;
	/** A model on the user's own API key (gateway BYOK, id `my/<name>`). */
	byok?: boolean;
	/**
	 * Present only on a person's own custom model (`custom:<id>`), which is
	 * listed beside the catalogue and inherits everything else from this base.
	 */
	customBase?: { id: string; displayName: string };
}>;

export type GETModelResponse = GETModelsResponse[number] & {
	providers?: Array<Record<string, unknown>>;
	parameters: BackendModel["parameters"];
};

export type GETOldModelsResponse = Array<{
	id: string;
	name: string;
	displayName: string;
	transferTo?: string;
}>;

export interface FeatureFlags {
	loginEnabled: boolean;
	isAdmin: boolean;
	/** The composer shows the record-and-transcribe microphone: the Voice mode is "model" and this user can use a transcription model. */
	transcriptionEnabled: boolean;
	/** How dictation works: "browser" (Web Speech), "model" (record, then transcribe through the gateway) or "off". Administration -> Voice. */
	dictationMode: "browser" | "model" | "off";
	/** The composers show the browser's dictation button (where supported). Differs from `dictationMode === "browser"` only for the old values with the deprecated pair set. */
	dictationBrowser: boolean;
	/** This user can attach audio: a transcription model resolves for them. */
	audioAttachments: boolean;
	/** This user can generate images: an image model resolves for them. */
	imageGeneration: boolean;
	/** Fixed model used for background tasks (e.g. conversation titles); null when tasks follow the conversation's model */
	taskModelId: string | null;
	/**
	 * Whether the deployment allows the "install packages from PyPI" code
	 * sandbox setting at all — false when the admin kill-switch
	 * (`CHAT_PYODIDE_PYPI_DISABLED`) is set, regardless of what any user has
	 * stored. The user's own `pyodidePyPiInstallEnabled` setting is the
	 * separate choice (on unless stored `false`); both must allow for the sandbox to actually reach
	 * PyPI.
	 */
	pyodidePyPiInstallAllowed: boolean;
	/**
	 * Whether the deployment runs the model's `execute_code` in the server sandbox
	 * (`CHAT_CODE_EXECUTION=server`). The sandbox has no network and no package installs, so
	 * the PyPI setting is hidden then.
	 */
	modelCodeOnServer: boolean;
	/**
	 * Seconds one sandbox code run may take before the browser stops it and
	 * restarts the sandbox (`CHAT_CODE_RUN_TIMEOUT_SECONDS`; default 60, hard
	 * ceiling 300).
	 */
	codeRunTimeoutSeconds: number;
	/**
	 * Where code runs (`CHAT_CODE_EXECUTION`): `browser` is the person's own
	 * sandbox, `off` switches every execution feature off (a configured `server`
	 * backend has no implementation yet and reads as `off`). The client decides
	 * whether to run, resume and show hints from this alone.
	 */
	codeExecution: "browser" | "off";
	/**
	 * Whether the deployment exposes the Usage & billing settings tab
	 * (`CHAT_USAGE_ENABLED`). On whenever a gateway is configured unless the
	 * variable is `false`: a deployment without Pystino has
	 * no gateway to read quotas or spend from, and this flag is what keeps it
	 * from depending on one. The billing-group selector moved into that same
	 * tab and is gated on this flag too — both are gateway concepts (ADR
	 * 0061), so hiding one without the other would orphan a control nobody
	 * asked for.
	 */
	usageEnabled: boolean;
	/**
	 * Whether the deployment runs the knowledge pipeline
	 * (`CHAT_KNOWLEDGE_ENABLED`, on unless explicitly `"false"`). Off hides
	 * the Knowledge workspace tab, the project and composer affordances, and
	 * the admin section — a deployment without the chat's Postgres has no
	 * store behind them, and a tab that only errors is worse than none.
	 */
	knowledgeEnabled: boolean;
	/**
	 * Whether the deployment keeps standing personal facts
	 * (`CHAT_MEMORY_ENABLED`, on unless explicitly `"false"`). Off hides the
	 * Memory workspace tab and refuses its routes, and the `remember`/`forget`
	 * tools are never offered. Each person's own `Settings.memoryEnabled` is
	 * the separate opt-in, and defaults off — both must be true before
	 * anything is stored or injected.
	 */
	memoryEnabled: boolean;
	/** Whether the assistant may hand work to sub-agents (`delegate`, `research`). Administration -> Sub-agents. */
	delegationEnabled: boolean;
	/**
	 * Whether artifact share links are on (ADR 0120): the environment default
	 * (`ARTIFACT_SHARING_ENABLED`) unless the administrator's toggle says otherwise.
	 * Off hides Share, refuses the API and stops existing links resolving.
	 */
	artifactSharingEnabled: boolean;
	/**
	 * Whether this origin serves the Pystino console at /console
	 * (`CHAT_CONSOLE_ENABLED`). On means the gateway profiles (homelab, team,
	 * enterprise): the chat's admin panel links to the console for the
	 * platform side — providers, models, prices, quotas, users. Off means the
	 * standalone profiles: satellite's Pystino is central's and its console
	 * is not this origin's to serve, generic has no Pystino at all — a link
	 * to an unserved /console would be a 404 wearing the name of a feature.
	 * Also false for a person whose groups withhold console access (Pystino's
	 * `console` capability): every console link and console-only control
	 * follows this one flag, so a chat-only user is never pointed at a page
	 * that would refuse them. An older gateway (no flag) reads as allowed.
	 */
	consoleEnabled: boolean;
	/**
	 * Whether *this person* may open the `/code` remote-agent panel
	 * (ADR 0096): the deployment switch (`CODE_AGENTS_ENABLED`, off unless
	 * explicitly `"true"`) and, on a gateway deployment, the person's own
	 * `capabilities.code_agents` — deny until the gateway's `/v1/me` answer
	 * says true, with an older gateway (a body carrying no `capabilities`
	 * key) still reading as allowed, and a gateway that cannot be asked
	 * riding the person's last valid answer for five minutes before it
	 * denies. Off hides the sidebar switch and the route answers 404; this
	 * is the client's only source for the switch, so it must never carry the
	 * deployment-wide answer.
	 */
	codeAgentsEnabled: boolean;
	/**
	 * The chat's own OIDC issuer (`OPENID_PROVIDER_URL`) — the bundled
	 * Authelia or whatever external IdP the deployment points at: the
	 * `--issuer` a machine's `galopin enroll` needs, so its OIDC lands on
	 * the provider that actually issued the deployment's tokens, rather than a
	 * path only the bundled Authelia serves.
	 */
	codeOidcIssuerUrl: string;
	/**
	 * The enrollment CLI's OAuth client id (`CODE_MACHINE_CLIENT_ID`, default
	 * `opencode-enrollment`) — the pairing dialog's one-liner only prints
	 * `--client-id` when a deployment has overridden it.
	 */
	codeOidcClientId: string;
	/** How galopin signs in (`CODE_MACHINE_FLOW`): `auto` unless the deployment fixes it. */
	codeMachineFlow: "device" | "loopback" | "auto";
	/**
	 * The gateway origin (or `/v1` base) `galopin enroll --gateway` needs
	 * (`CODE_GATEWAY_ORIGIN`). Empty on a deployment that hasn't set one; the
	 * dialog falls back to the browser's own origin rather than this
	 * endpoint guessing at a gateway address.
	 */
	codeGatewayOrigin: string;
}
