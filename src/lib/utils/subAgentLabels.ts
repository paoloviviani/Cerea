import { m } from "#lib/paraglide/messages.js";
import type { BackgroundTone } from "./backgroundWork";
import type { SubAgentPhase } from "./subAgents";

export const SUBAGENT_PHASE_LABELS: Record<SubAgentPhase, () => string> = {
	working: m["chat.subagent.phase.working"],
	waiting: m["chat.subagent.phase.waiting"],
	done: m["chat.subagent.phase.done"],
	failed: m["chat.subagent.phase.failed"],
	stopped: m["chat.subagent.phase.stopped"],
	background: m["chat.subagent.phase.background"],
};

export const SUBAGENT_PHASE_TONE: Record<SubAgentPhase, BackgroundTone> = {
	working: "busy",
	waiting: "warn",
	done: "good",
	failed: "bad",
	stopped: "neutral",
	background: "neutral",
};
