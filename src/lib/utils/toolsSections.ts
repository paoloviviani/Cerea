/**
 * The sections of the Tools page. Each is its own address (`/tools/<key>`), so deep links, the back
 * button and a long-press behave as on the Resources tabs. Schedules leads (it is the most used) and
 * hides when scheduled actions are switched off; the three standalone tools always show, and say on
 * their own page when nothing backs them.
 */
export type ToolsSection = "schedules" | "extraction" | "transcription" | "speech";

export const TOOLS_SECTIONS: readonly ToolsSection[] = [
	"schedules",
	"extraction",
	"transcription",
	"speech",
];

export interface ToolsFlags {
	chatSchedulesEnabled?: boolean;
	codeSchedulesEnabled?: boolean;
}

export function schedulesAvailable(flags: ToolsFlags): boolean {
	return flags.chatSchedulesEnabled === true || flags.codeSchedulesEnabled === true;
}

export function availableToolsSections(flags: ToolsFlags): ToolsSection[] {
	return TOOLS_SECTIONS.filter((key) => key !== "schedules" || schedulesAvailable(flags));
}

export function firstToolsSection(flags: ToolsFlags): ToolsSection {
	return availableToolsSections(flags)[0];
}

/** Where `/schedules` lived: the same query under Tools → Schedules, `base` included by the caller. */
export function legacySchedulesTarget(url: URL, base = ""): string {
	return `${base}/tools/schedules${url.search}`;
}
