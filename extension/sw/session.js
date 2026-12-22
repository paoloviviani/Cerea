/*
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * The extension side of Playwright's "extension protocol v3": the browser-level CDP target that
 * Playwright MCP talks to. Adapted from Microsoft's Playwright extension (packages/extension,
 * src/clientSession.ts and src/tabRegistry.ts, read from the published build 0.7.0).
 *
 * Changes made for Cerea: the transport is the Cerea link, not a loopback WebSocket; the tabs are
 * those of the one "Cerea" group (no connect page, picker or token); an allowlist of debugger
 * methods and their parameters; forbidden origins; navigation checks; credential scrubbing; every command and event checks
 * the group live; browser-level commands are never forwarded to a tab.
 */

import {
	BROWSER_METHODS,
	DROPPED_EVENTS,
	NAVIGATION_METHODS,
	childUrlAllowed,
	originForbidden,
	refuse,
	scrubHistory,
	scrubSecrets,
	tabParams,
	tabUrlAllowed,
} from "./policy.js";

export const SUPPORTED_PROTOCOL_VERSION = 3;
/** The most one message of the pipe may be (§10.9). */
export const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

/**
 * @typedef {object} Target a tab this session has attached
 * @property {string} sessionId the flat session id Playwright uses
 * @property {Record<string, unknown> & { targetId: string }} targetInfo
 * @property {Set<string>} children child sessions Chrome reported under this tab
 * @property {Map<string, Map<number, string>>} contexts per child session ("" for the tab), the
 *   current JavaScript contexts of allowed pages: id to unique id
 *
 * @typedef {object} SessionOptions
 * @property {typeof chrome} api
 * @property {import("./group.js").TabGroup} group
 * @property {() => import("./policy.js").Forbidden} forbidden
 * @property {(message: string) => void} send a message of Playwright's protocol, to Cerea
 * @property {() => void} [onTabsChanged] the set of attached tabs changed
 */

export class Session {
	/** @param {SessionOptions} options */
	constructor(options) {
		this.api = options.api;
		this.group = options.group;
		this.forbidden = options.forbidden;
		this.sendMessage = options.send;
		this.onTabsChanged = options.onTabsChanged ?? (() => {});
		this.closed = false;
		this.autoAttach = false;
		/** @type {Set<number>} tabs that may be attached */
		this.claimed = new Set();
		/** @type {Map<number, Target>} */
		this.targets = new Map();
		/** @type {Map<number, Promise<Target>>} */
		this.attaching = new Map();
		/** @type {Set<number>} tabs held back until their page changes */
		this.banned = new Set();
		this.counter = 0;
		/** Everything Playwright receives goes through this chain, so order is kept. */
		this.outbox = Promise.resolve();
		/** Commands are checked and sent to Chrome one after another, in the order received. */
		this.inbox = Promise.resolve();
	}

	/** Claims every tab already in the group. */
	async start() {
		for (const tab of await this.group.tabs()) await this.claim(tab);
	}

	/**
	 * Queues a message. Call it as soon as Chrome answers or reports, so that Playwright sees
	 * answers and events in Chrome's order: it starts listening for a frame's events when the
	 * answer before them arrives.
	 *
	 * @param {Record<string, unknown>} message
	 * @param {number} [tabId] checked to be in the group still
	 * @param {boolean} [answer] the answer to a command: turned into a refusal, not dropped
	 */
	#emit(message, tabId, answer = false) {
		this.outbox = this.outbox.then(async () => {
			if (this.closed) return;
			if (tabId !== undefined && !(await this.group.member(tabId))) {
				if (!answer) return;
				message = {
					id: message.id,
					sessionId: message.sessionId,
					error: { message: "Cerea refused: the tab left the Cerea tab group" },
				};
				void this.release(tabId);
			}
			if (this.closed) return;
			let text = JSON.stringify(message);
			if (text.length > MAX_MESSAGE_BYTES / 4 && new Blob([text]).size > MAX_MESSAGE_BYTES) {
				text = JSON.stringify({
					id: message.id,
					sessionId: message.sessionId,
					error: { message: "The result is too large to send." },
				});
				if (message.id === undefined) return;
			}
			this.sendMessage(text);
		});
		this.outbox = this.outbox.catch((error) => console.warn("[cerea]", errorText(error)));
		return this.outbox;
	}

	/** A tab of the group may be used; attaches it if Playwright asked to be told. */
	async claim(/** @type {chrome.tabs.Tab} */ tab) {
		const id = tab.id;
		if (this.closed || id === undefined || this.banned.has(id)) return;
		if (!(await this.group.member(id))) return;
		if (!this.#allowed(tab)) return;
		this.claimed.add(id);
		if (this.autoAttach) await this.attach(id).catch(() => {});
	}

	/** @param {chrome.tabs.Tab} tab */
	#allowed(tab) {
		const forbidden = this.forbidden();
		const url = tab.url || tab.pendingUrl;
		if (!tabUrlAllowed(url, forbidden)) return false;
		return !tab.pendingUrl || tabUrlAllowed(tab.pendingUrl, forbidden);
	}

	/**
	 * A tab changed: released when it left the group or landed on a disallowed page, claimed when
	 * it now may be used.
	 *
	 * @param {chrome.tabs.Tab} tab
	 * @param {{ url?: string }} change
	 */
	async update(tab, change) {
		const id = /** @type {number} */ (tab.id);
		if (change.url) this.banned.delete(id);
		if (!(await this.group.member(id)) || !this.#allowed(tab)) {
			await this.release(id);
			return;
		}
		if (!this.claimed.has(id)) await this.claim(tab);
	}

	/** Lets a tab go: Playwright sees its page close and the debugger detaches. */
	async release(/** @type {number} */ tabId) {
		this.claimed.delete(tabId);
		const target = this.targets.get(tabId);
		if (!target) return;
		this.targets.delete(tabId);
		this.onTabsChanged();
		// Queued, not filtered: the tab is gone from the group by now.
		void this.#emit({
			method: "Target.detachedFromTarget",
			params: { sessionId: target.sessionId, targetId: target.targetInfo.targetId },
		});
		await this.api.debugger.detach({ tabId }).catch(() => {});
	}

	/** Detaches everything; nothing more is sent. */
	async close() {
		this.closed = true;
		const ids = [...this.targets.keys()];
		this.targets.clear();
		this.claimed.clear();
		this.onTabsChanged();
		await Promise.all(ids.map((tabId) => this.api.debugger.detach({ tabId }).catch(() => {})));
	}

	/** One attach per tab at a time. @param {number} tabId @returns {Promise<Target>} */
	attach(tabId) {
		const existing = this.targets.get(tabId);
		if (existing) return Promise.resolve(existing);
		let pending = this.attaching.get(tabId);
		if (!pending) {
			pending = this.#attach(tabId).finally(() => this.attaching.delete(tabId));
			this.attaching.set(tabId, pending);
		}
		return pending;
	}

	/** @param {number} tabId */
	async #attach(tabId) {
		const usable = async () => {
			const tab = await this.group.member(tabId);
			return !this.closed && tab && this.#allowed(tab) ? tab : null;
		};
		if (!(await usable())) throw new Error("Cerea refused: that tab may not be used");
		try {
			await this.api.debugger.attach({ tabId }, "1.3");
		} catch (error) {
			// An attachment left behind by a service worker that was stopped.
			await this.api.debugger.detach({ tabId }).catch(() => {});
			await this.api.debugger.attach({ tabId }, "1.3");
		}
		try {
			const info = /** @type {any} */ (
				await this.api.debugger.sendCommand({ tabId }, "Target.getTargetInfo")
			).targetInfo;
			const tab = await usable();
			if (!tab) throw new Error("Cerea refused: that tab may not be used");
			// A blank page inherits the origin of whoever opened it.
			if (/^about:/.test(tab.url ?? "")) {
				const origin = /** @type {any} */ (
					await this.api.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
						expression: "self.origin",
						returnByValue: true,
					})
				).result?.value;
				if (originForbidden(origin, this.forbidden())) {
					this.banned.add(tabId);
					throw new Error("Cerea refused: that tab may not be used");
				}
			}
			if (!(await usable())) throw new Error("Cerea refused: that tab may not be used");
			/** @type {Target} */
			const target = {
				sessionId: `pw-tab-${++this.counter}`,
				targetInfo: info,
				children: new Set(),
				contexts: new Map(),
			};
			this.targets.set(tabId, target);
			this.onTabsChanged();
			void this.#emit(
				{
					method: "Target.attachedToTarget",
					params: {
						sessionId: target.sessionId,
						targetInfo: { ...info, attached: true, tabId },
						waitingForDebugger: false,
					},
				},
				tabId
			);
			return target;
		} catch (error) {
			await this.api.debugger.detach({ tabId }).catch(() => {});
			throw error;
		}
	}

	/**
	 * A debugger event from Chrome.
	 *
	 * @param {{ tabId?: number, sessionId?: string }} source
	 * @param {string} method
	 * @param {any} params
	 */
	onEvent(source, method, params) {
		const tabId = source.tabId;
		if (tabId === undefined) return;
		const target = this.targets.get(tabId);
		if (!target) return;
		if (source.sessionId && !target.children.has(source.sessionId)) return;
		const forbidden = this.forbidden();

		if (method === "Target.attachedToTarget") {
			if (!childUrlAllowed(params.targetInfo?.url, forbidden)) {
				this.#refuseChild(tabId, source.sessionId, params.sessionId);
				return;
			}
			target.children.add(params.sessionId);
		} else if (method === "Target.detachedFromTarget") {
			if (!target.children.delete(params.sessionId)) return;
			target.contexts.delete(params.sessionId);
		} else if (method === "Page.frameNavigated") {
			const url = params.frame?.url;
			const main = !source.sessionId && !params.frame?.parentId;
			const bad = main ? !tabUrlAllowed(url, forbidden) : !childUrlAllowed(url, forbidden);
			if (bad) {
				this.#refuseFrame(tabId, target, source.sessionId);
				return;
			}
		} else if (method === "Runtime.executionContextCreated") {
			const context = params.context;
			if (context?.auxData?.isDefault && originForbidden(context.origin, forbidden)) {
				this.#refuseFrame(tabId, target, source.sessionId);
				return;
			}
			if (context && !originForbidden(context.origin, forbidden)) {
				let contexts = target.contexts.get(source.sessionId ?? "");
				if (!contexts) target.contexts.set(source.sessionId ?? "", (contexts = new Map()));
				contexts.set(context.id, context.uniqueId);
			}
		} else if (method === "Runtime.executionContextDestroyed") {
			target.contexts.get(source.sessionId ?? "")?.delete(params.executionContextId);
		} else if (method === "Runtime.executionContextsCleared") {
			target.contexts.delete(source.sessionId ?? "");
		}
		if (DROPPED_EVENTS.has(method)) return;
		// A file the user dragged over an intercepting tab would name its place on the computer.
		if (method === "Input.dragIntercepted" && params.data?.files) {
			params = { ...params, data: { ...params.data, files: undefined } };
		}
		void this.#emit(
			{
				sessionId: source.sessionId ?? target.sessionId,
				method,
				params: method.startsWith("Network.") ? scrubSecrets(params) : params,
			},
			tabId
		);
	}

	/**
	 * A frame on a forbidden page: an out-of-process frame is cut off; anything else takes the
	 * whole tab out until its page changes.
	 *
	 * @param {number} tabId
	 * @param {Target} target
	 * @param {string | undefined} childSessionId
	 */
	#refuseFrame(tabId, target, childSessionId) {
		if (childSessionId) {
			target.children.delete(childSessionId);
			this.#refuseChild(tabId, undefined, childSessionId);
			void this.#emit(
				{
					sessionId: target.sessionId,
					method: "Target.detachedFromTarget",
					params: { sessionId: childSessionId },
				},
				tabId
			);
			return;
		}
		this.banned.add(tabId);
		void this.release(tabId);
	}

	/** @param {number} tabId @param {string | undefined} parent @param {string} child */
	#refuseChild(tabId, parent, child) {
		const dbg = this.api.debugger;
		// Resume it first: a frame held for the debugger would otherwise stay frozen.
		void dbg
			.sendCommand({ tabId, sessionId: child }, "Runtime.runIfWaitingForDebugger")
			.catch(() => {})
			.then(() =>
				dbg.sendCommand(
					parent ? { tabId, sessionId: parent } : { tabId },
					"Target.detachFromTarget",
					{ sessionId: child }
				)
			)
			.catch(() => {});
	}

	/** One message from Playwright. */
	handle(/** @type {string} */ text) {
		/** @type {{ id?: number, method?: string, params?: any, sessionId?: string }} */
		let message;
		try {
			message = JSON.parse(text);
		} catch {
			return Promise.resolve();
		}
		const { id, method, params, sessionId } = message;
		if (typeof method !== "string" || this.closed) return Promise.resolve();
		const fail = (/** @type {unknown} */ error) =>
			this.#emit({ id, sessionId, error: { message: errorText(error) } });
		if (!sessionId) {
			return this.#browserCommand(method, params).then(
				(result) => this.#emit({ id, sessionId, result: result ?? {} }),
				fail
			);
		}
		/** @type {Promise<unknown>} */
		let done = Promise.resolve();
		this.inbox = this.inbox.then(async () => {
			try {
				const { tabId, target, send } = await this.#prepare(method, params, sessionId);
				// Not awaited here: one command that Chrome answers late must not hold the next.
				done = send().then((result) => {
					// Chrome reports a navigation before it answers from the new page: an answer
					// that arrives once the tab was let go may be about a forbidden page.
					if (this.targets.get(tabId) !== target) {
						return fail(new Error(`Cerea refused ${method}: that tab may not be used`));
					}
					return this.#emit({ id, sessionId, result: result ?? {} }, tabId, true);
				}, fail);
			} catch (error) {
				done = fail(error);
			}
		});
		return this.inbox.then(() => done);
	}

	/**
	 * Checks a tab's command; `send` passes it to Chrome.
	 *
	 * @param {string} method
	 * @param {any} params
	 * @param {string} sessionId
	 */
	async #prepare(method, params, sessionId) {
		const entry = [...this.targets].find(
			([, t]) => t.sessionId === sessionId || t.children.has(sessionId)
		);
		if (!entry) throw new Error(`No tab found for sessionId: ${sessionId}`);
		const [tabId, target] = entry;
		const safe = tabParams(method, params);
		const tab = await this.group.member(tabId);
		if (!tab || !this.#allowed(tab)) {
			await this.release(tabId);
			throw new Error(`Cerea refused ${method}: that tab may not be used`);
		}
		const child = target.sessionId === sessionId ? undefined : sessionId;
		const debuggee = child ? { tabId, sessionId: child } : { tabId };
		await this.#checkNavigation(method, safe, debuggee);
		// Nothing may have released the tab while the checks above waited.
		if (this.targets.get(tabId) !== target) {
			throw new Error(`Cerea refused ${method}: that tab may not be used`);
		}
		this.#pinContext(method, safe, target.contexts.get(child ?? ""));
		const send = async () => {
			let result;
			try {
				result = await this.api.debugger.sendCommand(debuggee, method, safe);
			} catch (error) {
				// Chrome's words for a unique id; Playwright knows the ones for a number.
				if (/uniqueContextId not found/.test(errorText(error))) throw noContext(method);
				throw error;
			}
			return method === "Page.getNavigationHistory"
				? scrubHistory(result, this.forbidden())
				: result;
		};
		return { tabId, target, send };
	}

	/**
	 * Script runs only in a context Chrome reported for an allowed page, named so that it cannot
	 * run in the page that replaced it while the command was on its way. (Without a context, or
	 * with a number another process reuses, it would run wherever the tab is by then.)
	 *
	 * @param {string} method
	 * @param {Record<string, any>} params
	 * @param {Map<number, string> | undefined} contexts
	 */
	#pinContext(method, params, contexts) {
		if (method === "Runtime.evaluate") {
			const unique = contexts?.get(params.contextId);
			if (!unique) throw noContext(method);
			delete params.contextId;
			params.uniqueContextId = unique;
		} else if (method === "DOM.resolveNode") {
			if (!contexts?.has(params.executionContextId)) throw noContext(method);
		} else if (method === "Runtime.callFunctionOn" && !params.objectId) {
			// An object belongs to one document and dies with it.
			throw noContext(method);
		}
	}

	/**
	 * @param {string} method
	 * @param {any} params
	 * @param {{ tabId: number, sessionId?: string }} debuggee
	 */
	async #checkNavigation(method, params, debuggee) {
		const forbidden = this.forbidden();
		if (NAVIGATION_METHODS.has(method) && !tabUrlAllowed(params?.url, forbidden)) {
			throw new Error(`Cerea refused: this browser may not open ${String(params?.url)}`);
		}
		if (method === "Page.navigateToHistoryEntry") {
			const history = /** @type {any} */ (
				await this.api.debugger.sendCommand(debuggee, "Page.getNavigationHistory")
			);
			const entry = history.entries?.find((/** @type {any} */ e) => e.id === params?.entryId);
			if (!entry || !tabUrlAllowed(entry.url, forbidden)) {
				throw new Error("Cerea refused: this browser may not go back to that page");
			}
		}
	}

	/** @param {string} method @param {any} params */
	async #browserCommand(method, params) {
		if (!BROWSER_METHODS.has(method)) throw refuse(method);
		switch (method) {
			case "Browser.getVersion":
				return {
					protocolVersion: "1.3",
					product: "Chrome/Extension-Bridge",
					userAgent: globalThis.navigator?.userAgent ?? "Cerea",
				};
			case "Browser.setDownloadBehavior":
				return {};
			case "Target.setAutoAttach":
				this.autoAttach = true;
				await Promise.all([...this.claimed].map((id) => this.attach(id).catch(() => {})));
				return {};
			case "Target.getTargetInfo":
				return {};
			case "Target.createTarget": {
				const url = params?.url || "about:blank";
				if (!tabUrlAllowed(url, this.forbidden())) {
					throw new Error(`Cerea refused: this browser may not open ${url}`);
				}
				await this.group.ensure();
				const windowId = (await this.group.windowId()) ?? undefined;
				const tab = await this.api.tabs.create({ url, windowId, active: !params?.background });
				const tabId = /** @type {number} */ (tab.id);
				if (!(await this.group.add(tabId))) {
					await this.api.tabs.remove(tabId).catch(() => {});
					throw new Error("The browser could not put a new tab in the Cerea group.");
				}
				this.claimed.add(tabId);
				const target = await this.attach(tabId);
				await this.outbox;
				return { targetId: target.targetInfo.targetId };
			}
			case "Target.closeTarget": {
				const found = [...this.targets].find(([, t]) => t.targetInfo.targetId === params?.targetId);
				if (!found || !(await this.group.member(found[0]))) return { success: false };
				await this.api.tabs.remove(found[0]);
				return { success: true };
			}
		}
		throw refuse(method);
	}
}

/** @param {string} method */
function noContext(method) {
	return refuse(method, "Cannot find context with specified id");
}

/** @param {unknown} error */
function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}
