/** Pure pieces of the desktop smoke's stdin interpreter: the panel geometry and cookie writes. */
import type { Pane } from "../shared/ipc.ts";

export interface TestRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface PanelView {
	id: string;
	visible: boolean;
	bounds: TestRect;
}

export interface PanelReportInput {
	open: boolean;
	pane: Pane;
	width: number;
	content: { width: number; height: number };
	cereaVisible: boolean;
	cerea: TestRect | null;
	panelRect: TestRect | null;
	views: PanelView[];
	cereaFocused: boolean;
	focusedPages: string[];
	working: boolean;
	menu: { label: string; accelerator: string } | null;
}

/** What the smoke's `panel` command prints. */
export function panelReport(i: PanelReportInput): Record<string, unknown> {
	return {
		open: i.open,
		pane: i.pane,
		width: i.width,
		content: { width: i.content.width, height: i.content.height },
		cereaVisible: i.cereaVisible,
		cerea: i.cerea,
		panelRect: i.panelRect,
		views: i.views,
		focus: { cerea: i.cereaFocused, pages: i.focusedPages },
		working: i.working,
		menu: i.menu,
	};
}

export interface CookieAction {
	/** Which of the profile's two sessions the cookie goes into. */
	partition: "cerea" | "panel";
	name: string;
	value: string;
	url: string;
}

/**
 * The cookies the smoke's `cookie <name>` command sets before it lists every profile's jars: the
 * same name in the Cerea session, `<name>-panel` in the browser panel's. `-` only lists.
 */
export function cookieActions(name: string, origin: string): CookieAction[] {
	if (name === "-") return [];
	return [
		{ partition: "cerea", name, value: "1", url: `${origin}/` },
		{ partition: "panel", name: `${name}-panel`, value: "1", url: `${origin}/` },
	];
}
