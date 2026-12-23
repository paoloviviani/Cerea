import { browser } from "$app/env";
import { createSettingsSaver } from "#lib/utils/settingsSave.ts";
import type { Accent, Background, Sidebar } from "#lib/utils/palettes.ts";
import type { ReasoningEffort, StreamingMode } from "#lib/types/Settings.ts";
import type { LocationMode } from "#lib/utils/location.ts";
import { getContext, setContext } from "svelte";
import { type Writable, writable, get } from "svelte/store";

type SettingsStore = {
	webSearchEnabled?: boolean;
	toolApprovalPolicy?: "always-allow" | "manual";
	pyodidePyPiInstallEnabled?: boolean;
	memoryEnabled?: boolean;
	/** On unless false: agents may reach the user's other computers (ADR 0121). */
	relayedCoordinationEnabled?: boolean;
	showRedactionValues?: boolean;
	locationMode?: LocationMode;
	locationPlace?: string;
	activeModel: string;
	globalSystemPrompt?: string;
	/** The administrator's instructions; only present when they chose to show them. Read-only. */
	adminInstructions?: string;
	multimodalOverrides: Record<string, boolean>;
	toolsOverrides: Record<string, boolean>;
	artifactsOverrides: Record<string, boolean>;
	hidePromptExamples: Record<string, boolean>;
	reasoningEffortOverrides: Record<string, ReasoningEffort>;
	reasoningOverrides: Record<string, boolean>;
	recentlySaved: boolean;
	streamingMode: StreamingMode;
	directPaste: boolean;
	hapticsEnabled: boolean;
	billingOrganization?: string;
	accent?: Accent;
	sidebar?: Sidebar;
	background?: Background;
	locale?: string;
};

type SettingsStoreWritable = Writable<SettingsStore> & {
	instantSet: (settings: Partial<SettingsStore>) => Promise<void>;
	initValue: <K extends keyof SettingsStore>(
		key: K,
		nestedKey: string,
		value: string | boolean
	) => Promise<void>;
};

export function useSettingsStore() {
	return getContext<SettingsStoreWritable>("settings");
}

export function createSettingsStore(initialValue: Omit<SettingsStore, "recentlySaved">) {
	const baseStore = writable({ ...initialValue, recentlySaved: false });

	const saver = createSettingsSaver(initialValue);
	let timeoutId: NodeJS.Timeout;
	let showSavedOnNextSync = false;

	/** Save after a pause, so a run of changes is one save. */
	function saveSoon() {
		clearTimeout(timeoutId);
		timeoutId = setTimeout(async () => {
			try {
				await saver.flush();
			} catch {
				// Offline: nothing was saved, so nothing says it was.
				return;
			}

			if (showSavedOnNextSync) {
				// set savedRecently to true for 3s
				baseStore.update((s) => ({
					...s,
					recentlySaved: true,
				}));
				setTimeout(() => {
					baseStore.update((s) => ({
						...s,
						recentlySaved: false,
					}));
				}, 3000);
			}

			showSavedOnNextSync = false;
		}, 300);
	}

	// Closing the page must not lose a choice still waiting for the pause.
	if (browser) {
		globalThis.addEventListener?.("pagehide", () => {
			clearTimeout(timeoutId);
			saver.leave();
		});
	}

	async function setSettings(settings: Partial<SettingsStore>) {
		baseStore.update((s) => ({
			...s,
			...settings,
		}));

		if (browser) {
			showSavedOnNextSync = true; // User edit, should show "Saved"
			saver.note(get(baseStore));
			saveSoon();
		}
	}

	async function initValue<K extends keyof SettingsStore>(
		key: K,
		nestedKey: string,
		value: string | boolean
	) {
		const currentStore = get(baseStore);
		const currentNestedObject = currentStore[key] as Record<string, string | boolean>;

		// Only initialize if undefined
		if (currentNestedObject?.[nestedKey] !== undefined) {
			return;
		}

		// Update the store
		const newNestedObject = {
			...(currentNestedObject || {}),
			[nestedKey]: value,
		};

		baseStore.update((s) => ({
			...s,
			[key]: newNestedObject,
		}));

		// Save to server (debounced) - note: we don't set showSavedOnNextSync
		if (browser) {
			saver.note(get(baseStore));
			saveSoon();
		}
	}
	async function instantSet(settings: Partial<SettingsStore>) {
		baseStore.update((s) => ({
			...s,
			...settings,
		}));

		if (browser) {
			saver.note(get(baseStore), Object.keys(settings));
			await saver.flush();
		}
	}

	const newStore = {
		subscribe: baseStore.subscribe,
		set: setSettings,
		instantSet,
		initValue,
		update: (fn: (s: SettingsStore) => SettingsStore) => {
			setSettings(fn(get(baseStore)));
		},
	} satisfies SettingsStoreWritable;

	setContext("settings", newStore);

	return newStore;
}
