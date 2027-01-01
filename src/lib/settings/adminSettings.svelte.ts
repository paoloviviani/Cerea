/**
 * What Administration → Assistant and its neighbours keep on the server: one `RemoteSetting` per
 * endpoint, shared by the list (which shows its value) and its screen.
 *
 * Browser only: nothing here is read while a page renders on the server, so no value can pass from
 * one administrator's request to another's.
 */
import { base } from "#lib/utils/base.ts";
import { thrownSentence } from "#lib/utils/apiV3Sentence.ts";
import { m } from "#lib/paraglide/messages.js";
import { RemoteSetting } from "#lib/settings/remoteSetting.svelte.ts";
import type {
	KnowledgeChange,
	KnowledgeSetting,
	ReaderSetting,
} from "#lib/settings/adminKnowledge.ts";
import type { FONT_IDS } from "#lib/utils/slides/themes.ts";

interface EnvAware {
	/** False when the service reads its configuration from the environment only. */
	configurable: boolean;
}
export interface SwitchSetting extends EnvAware {
	enabled: boolean;
}
export interface InstructionsSetting extends EnvAware {
	instructions: string;
	visible: boolean;
	max: number;
}
export interface ChatToolSetting {
	settings: {
		mode: "allow" | "auto";
		decisionModelId: string | null;
		threshold: number;
		instructions: string;
	};
	frame: { top: string; bottom: string; defaultInstructions: string };
	killSwitchOn: boolean;
	decisionModels: string[];
	catalogue: "ok" | "unreachable" | "no_gateway";
	limits: { instructionsMax: number; thresholdMin: number; thresholdMax: number };
}
export interface CompactionSetting extends EnvAware {
	percent: number;
	min: number;
	max: number;
}
export interface BrowserSetting extends EnvAware {
	enabled: boolean;
	max_file_mb?: number;
	sites_allow: string[];
	sites_deny: string[];
	limits: { maxFileMb?: { min: number; max: number } };
}
export type DictationMode = "browser" | "model" | "off";
export interface DictationSetting extends EnvAware {
	mode: DictationMode;
	legacyTranscription?: boolean;
}
export interface GatewayModelSetting {
	/** What is used now, and the administrator's own choice (null: the deployment default). */
	model: string | null;
	stored_model: string | null;
	available_models: string[];
	account_available?: boolean;
	account_reason?: string | null;
}
export interface ImagesSetting extends GatewayModelSetting {
	ask_first: boolean;
}
export interface SlidesSetting extends EnvAware {
	defaults: { font?: (typeof FONT_IDS)[number] | string; accent?: string; logo?: string };
}
export interface TitleModelSetting extends EnvAware {
	model: string | null;
	unused_model: string | null;
	available_models: { id: string; name: string; reasoning: boolean }[];
}
export interface HiddenModelsSetting extends EnvAware {
	models: {
		id: string;
		name: string;
		reasoning: boolean;
		hidden: boolean;
		env_unlisted: boolean;
		is_default: boolean;
	}[];
}

export interface WebSearchSetting {
	/** Web search for the administrator's billing group; `unknown` when the gateway did not answer. */
	state: "on" | "off" | "none" | "unknown";
	/** The backend that group searches with, when the gateway says. */
	backend: string | null;
}
export interface AgentReviewSwitch {
	enabled: boolean;
	killSwitchOn: boolean;
}
export interface StorageSetting extends EnvAware {
	/** How long files made by code are kept; 0 is until their chat is deleted. */
	retentionDays: number;
	defaultDays: number;
	maxDays: number;
	files: number;
	bytes: number;
	expiring: { files: number; bytes: number };
	/** The versions kept per artifact now (0: no limit), the environment's own value, and whether
	 * an administrator's value replaces it. */
	maxArtifactVersions: number;
	maxArtifactVersionsEnv: number;
	maxArtifactVersionsOverridden: boolean;
	maxArtifactVersionsLimit: number;
}

/** The sentence in an error's body: a JSON `message`, or the gateway's own words as they are.
 *  A proxy's HTML page is nobody's sentence. */
function messageOf(text: string): string {
	try {
		return (JSON.parse(text) as { message?: string }).message ?? "";
	} catch {
		return text.trimStart().startsWith("<") ? "" : text;
	}
}

async function send<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(`${base}/api/v2/admin/${path}`, init);
	if (!response.ok) {
		const said = messageOf(await response.text().catch(() => ""));
		throw new Error(said || m["admin.common.error_status"]({ status: response.status }));
	}
	return (await response.json()) as T;
}

function at<T extends object, P extends object = Partial<T>>(path: string, method = "PUT") {
	return new RemoteSetting<T, P>({
		read: () => send<T>(path),
		write: (patch) => send<Partial<T>>(path, json(method, patch)),
		sentence,
	});
}

const sentence = (err: unknown, during: "read" | "save") =>
	thrownSentence(
		err,
		during === "read" ? m["admin.common.read_failed"]() : m["admin.common.save_failed"]()
	);

const json = (method: string, body: unknown): RequestInit => ({
	method,
	headers: { "content-type": "application/json" },
	body: JSON.stringify(body),
});

/** What a shorter period would remove. */
export const filesExpiring = async (days: number) =>
	(await send<StorageSetting>(`storage?days=${days}`)).expiring;

const build = () => ({
	instructions: at<InstructionsSetting>("instructions"),
	subAgents: at<SwitchSetting>("delegation", "PATCH"),
	chatTools: at<ChatToolSetting, Partial<ChatToolSetting["settings"]>>("chat-tool-approval"),
	codeMode: at<SwitchSetting>("code-mode", "PATCH"),
	compaction: at<CompactionSetting>("compaction", "PATCH"),
	browser: at<BrowserSetting>("browser"),
	starters: at<SwitchSetting>("starters"),
	dictation: at<DictationSetting>("dictation", "PATCH"),
	transcription: at<GatewayModelSetting, { model: string | null }>("transcription"),
	images: at<ImagesSetting>("images"),
	slides: at<SlidesSetting, SlidesSetting["defaults"]>("slides"),
	titleModel: at<TitleModelSetting, { model: string | null }>("title-model"),
	hiddenModels: at<HiddenModelsSetting, { model: string; hidden: boolean }>("hidden-models"),
	// Read only: there is nothing to save.
	webSearch: at<WebSearchSetting, never>("web-search"),
	agentReview: at<AgentReviewSwitch, { enabled: boolean }>("agent-review"),
	ownModels: at<{ enabled: boolean; applies: boolean }, { enabled: boolean }>("own-models"),
	knowledge: at<KnowledgeSetting, Partial<KnowledgeChange>>("knowledge"),
	reader: at<ReaderSetting, { extractor_model: string }>("document-reader"),
	storage: new RemoteSetting<
		StorageSetting,
		{ retentionDays?: number; maxArtifactVersions?: number | null }
	>({
		read: () => send("storage"),
		// The answer to a change leaves out what follows from it (the environment's value, the files).
		write: async (patch) => {
			await send("storage", json("PATCH", patch));
			// Kept already: a failed read afterwards is not a failed save.
			return send<StorageSetting>("storage").catch(() => ({
				...(patch.retentionDays === undefined ? {} : { retentionDays: patch.retentionDays }),
				...(patch.maxArtifactVersions == null
					? {}
					: { maxArtifactVersions: patch.maxArtifactVersions }),
			}));
		},
		sentence,
	}),
});

export type AdminSettings = ReturnType<typeof build>;

let settings = build();

export const adminSettings = (): AdminSettings => settings;

/** For tests: every one starts unread again. */
export function resetAdminSettings(): void {
	settings = build();
}
