// A small in-memory `chrome` for the unit tests: storage, permissions, tabs, tab groups, windows, debugger.

const area = () => {
	const data = new Map();
	return {
		data,
		async get(key) {
			return data.has(key) ? { [key]: structuredClone(data.get(key)) } : {};
		},
		async set(values) {
			for (const [k, v] of Object.entries(values)) data.set(k, structuredClone(v));
		},
		async remove(key) {
			data.delete(key);
		},
	};
};

export const event = () => {
	const listeners = [];
	return {
		addListener: (fn) => listeners.push(fn),
		fire: (...args) => listeners.forEach((fn) => fn(...args)),
	};
};

/** Every origin is granted until `take`n away; `give` grants it again. */
function permissions() {
	const taken = new Set();
	const onAdded = event();
	const onRemoved = event();
	return {
		onAdded,
		onRemoved,
		async contains({ origins }) {
			return origins.every((origin) => !taken.has(origin));
		},
		take(origin) {
			taken.add(origin);
			onRemoved.fire({ origins: [origin] });
		},
		give(origin) {
			taken.delete(origin);
			onAdded.fire({ origins: [origin] });
		},
	};
}

export function fakeChrome() {
	let nextTab = 1;
	let nextGroup = 100;
	const tabs = new Map();
	const groups = new Map();
	const calls = [];
	const attached = new Set();
	const api = {
		calls,
		attached,
		state: { tabs, groups, lastFocused: 1 },
		storage: { local: area(), session: area() },
		permissions: permissions(),
		tabs: {
			async create({ url, windowId = 1, active = true }) {
				const tab = { id: nextTab++, url, windowId, active, groupId: -1, title: url };
				tabs.set(tab.id, tab);
				calls.push(["tabs.create", url, windowId, active]);
				return { ...tab };
			},
			async get(id) {
				if (!tabs.has(id)) throw new Error("No tab with id");
				return { ...tabs.get(id) };
			},
			async query({ groupId }) {
				return [...tabs.values()].filter((t) => t.groupId === groupId).map((t) => ({ ...t }));
			},
			async group({ tabIds, groupId, createProperties }) {
				const id = groupId ?? nextGroup++;
				if (!groups.has(id)) {
					groups.set(id, { id, windowId: createProperties?.windowId ?? 1 });
				}
				for (const tabId of tabIds) {
					Object.assign(tabs.get(tabId), { groupId: id, windowId: groups.get(id).windowId });
				}
				return id;
			},
			async ungroup(tabId) {
				tabs.get(tabId).groupId = -1;
			},
			async update() {},
			async remove(id) {
				tabs.delete(id);
			},
		},
		tabGroups: {
			async get(id) {
				if (!groups.has(id)) throw new Error("No group with id");
				return { ...groups.get(id) };
			},
			async update(id, changes) {
				Object.assign(groups.get(id), changes);
			},
		},
		windows: {
			async getLastFocused() {
				if (api.state.lastFocused === null) throw new Error("No last-focused window");
				return { id: api.state.lastFocused };
			},
			async create({ url }) {
				const tab = await api.tabs.create({ url, windowId: 7 });
				return { id: 7, tabs: [tab] };
			},
			async update() {},
		},
		debugger: {
			sent: [],
			/** @type {(target: any, method: string, params: any) => Promise<any>} */
			reply: async (_target, method) =>
				method === "Target.getTargetInfo" ? { targetInfo: { targetId: "T" } } : {},
			async attach({ tabId }) {
				attached.add(tabId);
			},
			async detach({ tabId }) {
				attached.delete(tabId);
			},
			sendCommand(target, method, params) {
				this.sent.push([target, method, params]);
				return this.reply(target, method, params);
			},
		},
	};
	return api;
}
