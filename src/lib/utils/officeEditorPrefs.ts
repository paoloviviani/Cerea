/**
 * What a user chose about the Office editor on a desktop: open files for reading first (and edit with
 * the Edit button), and the compact or the full editor. Kept in this browser, per user (a shared
 * computer's next user starts with the defaults). A phone has its own editor and ignores both.
 */
export interface OfficeEditorPrefs {
	readingFirst: boolean;
	layout: "compact" | "full";
}

export const DEFAULT_OFFICE_EDITOR_PREFS: OfficeEditorPrefs = {
	readingFirst: true,
	layout: "compact",
};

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
		return {
			readingFirst:
				typeof parsed.readingFirst === "boolean"
					? parsed.readingFirst
					: DEFAULT_OFFICE_EDITOR_PREFS.readingFirst,
			layout: parsed.layout === "full" ? "full" : "compact",
		};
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
