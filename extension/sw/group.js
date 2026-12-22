/**
 * The "Cerea" tab group: the only tabs the extension may act on. One group at a time, found again
 * after a service worker restart by its stored id, never by its title.
 */

export const GROUP_TITLE = "Cerea";
const KEY = "group";

export class TabGroup {
	/** @param {typeof chrome} api */
	constructor(api) {
		this.api = api;
		/** @type {Promise<number> | null} */
		this.pending = null;
	}

	/** The stored group's id if it still exists, else -1. */
	async id() {
		const stored = (await this.api.storage.session.get(KEY))[KEY];
		if (typeof stored !== "number") return -1;
		try {
			await this.api.tabGroups.get(stored);
			return stored;
		} catch {
			return -1;
		}
	}

	/** The group's window, or null when there is no group. */
	async windowId() {
		const id = await this.id();
		if (id < 0) return null;
		try {
			return (await this.api.tabGroups.get(id)).windowId;
		} catch {
			return null;
		}
	}

	/**
	 * The group, creating it (from a new blank tab, never a tab the user has) if there is none.
	 * A group that exists elsewhere is used where it is.
	 *
	 * @param {number} [windowId] the window to create it in
	 * @returns {Promise<number>}
	 */
	ensure(windowId) {
		this.pending ??= this.#ensure(windowId).finally(() => {
			this.pending = null;
		});
		return this.pending;
	}

	/** @param {number | undefined} windowId */
	async #ensure(windowId) {
		const existing = await this.id();
		if (existing >= 0) return existing;
		const target = windowId ?? (await this.#lastNormalWindow());
		/** @type {number} */
		let tabId;
		if (target === undefined) {
			const win = await this.api.windows.create({ url: "about:blank" });
			tabId = /** @type {number} */ (win?.tabs?.[0]?.id);
		} else {
			const tab = await this.api.tabs.create({
				url: "about:blank",
				windowId: target,
				active: false,
			});
			tabId = /** @type {number} */ (tab.id);
		}
		const tab = await this.api.tabs.get(tabId);
		const groupId = await this.api.tabs.group({
			tabIds: [tabId],
			createProperties: { windowId: tab.windowId },
		});
		await this.api.storage.session.set({ [KEY]: groupId });
		await this.api.tabGroups.update(groupId, { title: GROUP_TITLE, color: "blue" });
		return groupId;
	}

	async #lastNormalWindow() {
		try {
			return (await this.api.windows.getLastFocused({ windowTypes: ["normal"] })).id;
		} catch {
			return undefined;
		}
	}

	/**
	 * The tab, only while it is in the group.
	 *
	 * @param {number} tabId
	 * @returns {Promise<chrome.tabs.Tab | null>}
	 */
	async member(tabId) {
		const id = await this.id();
		if (id < 0) return null;
		try {
			const tab = await this.api.tabs.get(tabId);
			return tab.groupId === id ? tab : null;
		} catch {
			return null;
		}
	}

	async tabs() {
		const id = await this.id();
		return id < 0 ? [] : await this.api.tabs.query({ groupId: id });
	}

	/**
	 * Puts a tab in the group (a tab opened by one of its tabs). The browser moves it to the
	 * group's window, so a pop-up window becomes a tab there.
	 *
	 * @param {number} tabId
	 */
	async add(tabId) {
		const id = await this.id();
		if (id < 0) return false;
		try {
			await this.api.tabs.group({ tabIds: [tabId], groupId: id });
			return true;
		} catch {
			return false; // the tab is gone, or the browser would not move it
		}
	}

	/** Takes a tab out if it is in the group (Cerea's own tabs never stay in it). */
	async exclude(/** @type {number} */ tabId) {
		if (await this.member(tabId)) await this.api.tabs.ungroup(tabId).catch(() => {});
	}

	/** Brings the group's window and first tab to the front. */
	async show() {
		const [first] = await this.tabs();
		if (!first?.id) return;
		await this.api.tabs.update(first.id, { active: true });
		await this.api.windows.update(first.windowId, { focused: true });
	}
}
