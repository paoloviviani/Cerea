import { defaultModel } from "$lib/server/models";
import type { Accent, Background, Neutral, Sidebar } from "$lib/utils/palettes";
import type { PushEventPrefs } from "$lib/utils/pushEvents";
import type { Timestamps } from "./Timestamps";
import type { User } from "./User";

export type StreamingMode = "raw" | "smooth";
export type { ReasoningEffort } from "$lib/utils/reasoningEfforts";
import type { ReasoningEffort } from "$lib/utils/reasoningEfforts";

export interface Settings extends Timestamps {
	userId?: User["_id"];
	sessionId?: string;

	activeModel: string;

	/**
	 * One system prompt applied to every chat turn, ahead of a custom model's
	 * own prompt and a project's context (`resolvePreprompt`). Chat only: not
	 * the /code agents, not title generation. Absent or empty means none.
	 *
	 * (The per-model `customPrompts` / `customPromptsEnabled` that used to sit
	 * here are gone; custom models carry their own prompt, and
	 * `dropPerModelPrompts` removes what was stored.)
	 */
	globalSystemPrompt?: string;

	/**
	 * Per‑model overrides to enable multimodal (image) support
	 * even when not advertised by the provider/model list.
	 * Only the `true` value is meaningful (enables images).
	 */
	multimodalOverrides?: Record<string, boolean>;

	/**
	 * Per‑model overrides to enable tool calling (OpenAI tools/function calling)
	 * even when not advertised by the provider list. Only `true` is meaningful.
	 */
	toolsOverrides?: Record<string, boolean>;

	/**
	 * Per-model artifacts toggle. Overrides the model's `supportsArtifacts`
	 * config flag in both directions: `true` enables artifacts on an unflagged
	 * model, `false` disables them on a flagged one.
	 */
	artifactsOverrides?: Record<string, boolean>;

	/**
	 * Per-model "extra guidance for smaller models": a few guard sentences in the tool prompt (do not
	 * call a tool unless needed, call independent tools together, never write a tool call as text).
	 * On unless this is `false` for the model; strong models can do without them.
	 */
	guidanceOverrides?: Record<string, boolean>;

	/**
	 * The user's default document reader for chat uploads: a gateway OCR model
	 * they may use. Absent follows the deployment's default reader. Set through
	 * `api/v2/user/document-reader`, which validates it. Knowledge bases carry
	 * their own (`VectorStore.readerModel`); past chats are never extracted.
	 */
	documentReader?: string;
	/** `documentReader` is a local reader (refuse, rather than fall back to a remote one). */
	documentReaderLocal?: boolean;

	/**
	 * Web search through the gateway's own backends (`POST /v1/search`,
	 * ADR 0058's plan phase 2). The user's opt-out: on unless this is `false`
	 * (absent on older settings documents counts as on), and there is no
	 * per-chat or per-message switch. The tool itself is only offered when
	 * the caller has at least one granted `kind: "search"` tier
	 * (`searchModelIds.length > 0`) — this expresses intent, the tier is the
	 * permission, so a missing Pystino search endpoint simply withholds the
	 * tool instead of failing the turn.
	 */
	webSearchEnabled?: boolean;

	/**
	 * The one global policy for model-initiated tool calls with external
	 * reach or side effects (ADR 0075): today that's `web_fetch` and MCP
	 * tools. Web search carries its own explicit button; `execute_code` runs
	 * client-side in the person's own browser. Absent (the default) is
	 * `manual`.
	 *
	 * - `"always-allow"`: gated calls run without asking.
	 * - `"manual"`: every gated call parks on an approval card (accept once /
	 *   accept for the conversation / deny the call). Conversation-lifetime
	 *   grants accumulate per tool on `Conversation.approvedTools`.
	 *
	 * Overridable per chat at the composer; per call the resolution is chat
	 * override, else this setting, else `manual`.
	 */
	toolApprovalPolicy?: "always-allow" | "manual";

	/**
	 * User choice (default ON: unset means on, a stored `false` is off) to let the code sandbox's micropip fetch
	 * arbitrary pure-Python packages from the public PyPI index, in addition
	 * to the vendored wheels every deployment serves same-origin. Off means
	 * micropip never reaches beyond this origin — no third-party egress; on, code
	 * may fetch packages from the public PyPI index. An
	 * admin kill-switch (`CHAT_PYODIDE_PYPI_DISABLED`) can force this off
	 * deployment-wide regardless of the stored value; see
	 * `FeatureFlags.pyodidePyPiInstallAllowed`, which reports whether the
	 * switch leaves the option available at all.
	 */
	pyodidePyPiInstallEnabled?: boolean;

	/**
	 * Whether standing personal facts are kept and carried into every
	 * conversation (see `$lib/types/Memory`). Off by default and stored as
	 * absent, the same judgement `Project.indexPastChats` makes: memory
	 * writes things somebody said into a store that outlives the
	 * conversation, and that is a decision worth making rather than
	 * discovering.
	 *
	 * Governs both halves at once — with it off nothing is injected into the
	 * prompt and the `remember`/`forget` tools are not offered — so turning
	 * it off is a full stop rather than a pause with a tool still writing.
	 * Stored facts survive it, because a switch that deleted them would make
	 * "let me try this off for a week" an irreversible act; the Memory screen
	 * is where deleting happens.
	 *
	 * The deployment's `CHAT_MEMORY_ENABLED` can withdraw the feature
	 * entirely regardless of this value (`FeatureFlags.memoryEnabled`).
	 */
	memoryEnabled?: boolean;

	/**
	 * Relayed coordination (ADR 0121): whether agents on one of this person's computers may read,
	 * message and start sessions on another (each use still shows a card). On unless this is
	 * `false`; absent counts as on. The deployment's `CODE_RELAYED_COORDINATION_ENABLED=false`
	 * wins over it, and so does a computer's own veto.
	 */
	relayedCoordinationEnabled?: boolean;

	/**
	 * Whether the gateway sends back the values its redaction hid, so the turn
	 * details can list them. Off by default and stored as absent: the values
	 * are kept with the chat, next to the original text, and only when this
	 * was on while the answer was made. Never exported or shared.
	 */
	showRedactionValues?: boolean;

	/**
	 * Opt-in location for the assistant (C18). Absent means `"off"`. `"place"`
	 * shares `locationPlace` (typed text); `"device"` shares the browser's
	 * coordinates, which are sent with each turn and never stored here. While
	 * on, one line reaches the model provider with every chat message.
	 */
	locationMode?: "off" | "place" | "device";
	locationPlace?: string;

	/**
	 * Per-model toggle to hide the prompt suggestions shown near the composer.
	 * When set to `true`, prompt examples for that model are suppressed.
	 */
	hidePromptExamples?: Record<string, boolean>;

	/**
	 * Per-model thinking effort. Sent as `reasoning_effort` to the OpenAI-compatible
	 * endpoint when set; omitted (provider default) when missing.
	 */
	reasoningEffortOverrides?: Record<string, ReasoningEffort>;

	/**
	 * Per-model override for whether the Reasoning-effort UI should appear and
	 * `reasoning_effort` should be forwarded. Falls back to `model.supportsReasoning`.
	 */
	reasoningOverrides?: Record<string, boolean>;

	/**
	 * Preferred assistant output behavior in the chat UI.
	 * - "raw": show provider-native stream chunks
	 * - "smooth": show smoothed stream chunks
	 */
	streamingMode: StreamingMode;
	directPaste: boolean;

	/**
	 * Whether haptic feedback is enabled on supported touch devices.
	 * Uses the ios-haptics library for cross-platform vibration.
	 */
	hapticsEnabled: boolean;

	/**
	 * The person's colour choices (Settings → Appearance), applied as
	 * `data-accent` / `data-neutral` on `<html>` — see `$lib/utils/palettes`.
	 * Absent means the default (blue, gray). Stored on the account, not in
	 * the browser, so they follow the person across devices.
	 */
	accent?: Accent;
	/**
	 * The person's chosen language (a Paraglide locale tag, e.g. "en"). Absent means
	 * "no choice": the cookie, then Accept-Language, then English (`$lib/i18n/resolve`).
	 */
	locale?: string;
	neutral?: Neutral;
	/** Sidebar surface and the main-area background (Settings → Appearance). Absent means flat / none. */
	sidebar?: Sidebar;
	background?: Background;

	/**
	 * Organization to bill inference requests to (ADR 0061).
	 * Stores the group's name. If empty/undefined, bills to the personal account.
	 */
	billingOrganization?: string;

	/**
	 * Which events send this person a push notification (Settings →
	 * Notifications). Only read for a person with at least one subscribed
	 * device, so having this unset is not "off" but "each event's default".
	 * Written by `/api/v2/push` alone, never by the general settings routes:
	 * those post a whole copy loaded at page open, which would overwrite a
	 * toggle made since.
	 */
	pushEvents?: PushEventPrefs;
}

export type SettingsEditable = Omit<Settings, "createdAt" | "updatedAt">;
// TODO: move this to a constant file along with other constants
export const DEFAULT_SETTINGS = {
	// defaultModel is unset during `vite build` (models aren't fetched at build time)
	activeModel: defaultModel?.id ?? "",
	// New accounts start with web search on. The turn still withholds the
	// tool when Pystino grants this caller no search backend, so deployments
	// without a search endpoint are unaffected. Older documents with the field
	// absent resolve as on too (see `resolveWebSearchEnabled`).
	webSearchEnabled: true,
	multimodalOverrides: {},
	toolsOverrides: {},
	artifactsOverrides: {},
	guidanceOverrides: {},
	hidePromptExamples: {},
	reasoningEffortOverrides: {},
	reasoningOverrides: {},
	streamingMode: "smooth",
	directPaste: false,
	hapticsEnabled: true,
	accent: "blue",
	neutral: "warm",
	sidebar: "contrast",
	background: "none",
} satisfies SettingsEditable;
