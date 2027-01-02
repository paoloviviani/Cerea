/**
 * The user's own settings for coding agents (Resources → Agents, ADR 0109): the approval model and
 * how new sessions begin. One `RemoteSetting` behind two screens, and one for the connectors the
 * agents may use; the list reads both for its values.
 *
 * Browser only, like `adminSettings`.
 */
import { m } from "#lib/paraglide/messages.js";
import { apiV3 } from "#lib/utils/apiV3.ts";
import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
import { RemoteSetting } from "#lib/settings/remoteSetting.svelte.ts";
import type { PermissionStep } from "#lib/types/machineProtocolConstants.ts";

export interface AgentReviewValues {
	/** A model is chosen. */
	enabled: boolean;
	decisionModelId: string | null;
	threshold: number;
	/** "" is the default policy, which follows its updates. */
	instructions: string;
	sessionStartStep?: PermissionStep | null;
	/** Null is the computer's default. */
	sessionStartModel?: string | null;
}
/** The fixed prompt and the default policy, from the server's own constants (never copied here). */
export interface AgentReviewFrame {
	defaultInstructions: string;
	top: string;
	bottom: string;
	exampleWithContext: { command: string; input: string };
}
export interface AgentReviewView {
	settings: AgentReviewValues;
	frame: AgentReviewFrame;
	sessionModels?: { id: string; name: string }[];
	deploymentEnabled: boolean;
	killSwitchOn: boolean;
	decisionModels: string[];
	catalogue: "ok" | "unreachable" | "no_gateway";
}

export interface AgentConnector {
	key: string;
	name: string;
	summary: string;
	detail?: string;
	unavailable?: "switched off" | "needs sign-in" | "same name";
}
export interface AgentConnectorsView {
	options: AgentConnector[];
	computers: { computerId: string; name: string; options: AgentConnector[] }[];
	selected: string[];
	appsToo: boolean;
}

const sentence = (err: unknown, during: "read" | "save") =>
	errorSentence(
		err,
		during === "read" ? m["workspace.agents.read_failed"]() : m["workspace.agents.save_failed"](),
		(status) => m["workspace.agents.error_status"]({ status })
	);

const build = () => ({
	review: new RemoteSetting<AgentReviewView, Partial<AgentReviewValues>>({
		read: () => apiV3<AgentReviewView>("/agents/auto-approval"),
		write: (body) => apiV3<AgentReviewView>("/agents/auto-approval", { method: "PATCH", body }),
		sentence,
	}),
	connectors: new RemoteSetting<AgentConnectorsView, { keys?: string[]; appsToo?: boolean }>({
		read: async () => {
			const data = await apiV3<Partial<AgentConnectorsView>>("/agents/connectors");
			return {
				options: data.options ?? [],
				computers: data.computers ?? [],
				selected: data.selected ?? [],
				appsToo: data.appsToo !== false,
			};
		},
		write: async (body) => {
			const data = await apiV3<Partial<AgentConnectorsView>>("/agents/connectors", {
				method: "PATCH",
				body,
			});
			return { selected: data.selected ?? [], appsToo: data.appsToo !== false };
		},
		sentence,
	}),
});

let settings = build();

export const agentSettings = () => settings;

/** For tests: both start unread again. */
export function resetAgentSettings(): void {
	settings = build();
}

/** Saves some of the values, and shows them at once. */
export function changeReview(patch: Partial<AgentReviewValues>): Promise<boolean> {
	const { review } = settings;
	const values = review.data?.settings;
	const on = patch.decisionModelId === undefined ? {} : { enabled: patch.decisionModelId !== null };
	return review.save(patch, values ? { shown: { settings: { ...values, ...patch, ...on } } } : {});
}

/** No decision model to choose: Auto has no approval model to give anything to. */
export const noDecisionModel = (view: AgentReviewView): boolean =>
	view.decisionModels.length === 0 && view.catalogue !== "unreachable";
