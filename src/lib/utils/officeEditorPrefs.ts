/**
 * What a user chose about the Office editor on a desktop: the full editor (the page layout) or the text
 * view (the server's reflowed reading view with its own pencil, which a phone gets, in the desktop
 * pane). Kept in this browser, per user (a shared computer's next user starts with the default). A phone
 * has its own editor and ignores it. Older versions also kept "reading first" and a compact layout:
 * the first is gone (files always open for reading) and the second is now "full".
 */
export interface OfficeEditorPrefs {
	layout: "full" | "text";
}

export const DEFAULT_OFFICE_EDITOR_PREFS: OfficeEditorPrefs = { layout: "full" };

const KEY = "cerea.officeEditor";

type Store = Pick<Storage, "getItem" | "setItem">;

function storeOf(): Store | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

export function loadOfficeEditorPrefs(
	userKey: string,
	store: Store | null = storeOf()
): OfficeEditorPrefs {
	try {
		const raw = store?.getItem(`${KEY}.${userKey}`);
		if (!raw) return { ...DEFAULT_OFFICE_EDITOR_PREFS };
		const parsed = JSON.parse(raw) as Partial<OfficeEditorPrefs>;
		return { layout: parsed.layout === "text" ? "text" : "full" };
	} catch {
		return { ...DEFAULT_OFFICE_EDITOR_PREFS };
	}
}

export function saveOfficeEditorPrefs(
	userKey: string,
	prefs: OfficeEditorPrefs,
	store: Store | null = storeOf()
): void {
	try {
		store?.setItem(`${KEY}.${userKey}`, JSON.stringify(prefs));
	} catch {
		// Private windows and full quotas: the choice lasts until the pane closes.
	}
}
