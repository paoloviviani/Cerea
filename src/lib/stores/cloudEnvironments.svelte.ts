import {
	CloudApiError,
	createEnvironment,
	deleteEnvironment,
	loadCloud,
	renameEnvironment,
	startEnvironment,
	stopEnvironment,
	type Availability,
	type EnvironmentView,
} from "#lib/cloudApi.ts";
import { m } from "#lib/paraglide/messages.js";
import { error as errorToast } from "#lib/stores/errors.ts";
import { cloudDefaultName } from "#lib/types/CloudEnvironment.ts";
import { refreshCodeDevices } from "#lib/stores/codeDeviceList.svelte.ts";
import { codeReauth, onCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { visibleInterval } from "#lib/utils/visibleInterval.ts";
import { onAppResume } from "#lib/utils/appResume.ts";

/**
 * The user's cloud environments (ADR 0130) as the Agents panel shows them. One shared state: the
 * header button, the progress cards and the machine rows all read it, and every action (create,
 * stop, start, rename, delete) goes through here so they all agree at once.
 *
 * `enabled` is the server's word for this user (the deployment has hosted environments, the
 * administrator has not turned them off, and the user may use coding agents at all). Until the
 * first answer, and whenever it says no or the call is refused, the whole feature stays hidden.
 */
export interface CloudState {
	/** The first availability answer has arrived (or failed). */
	loaded: boolean;
	enabled: boolean;
	reason: Availability["reason"];
	limit: number;
	used: number;
	/** Whether a new environment could reach the gateway; `sign_in_again` has its own notice. */
	gatewayAccess: Availability["gatewayAccess"];
	environments: EnvironmentView[];
	/** Creates still waiting on the server: the card shows "Creating" for them. */
	pending: { key: string; name: string }[];
	/** The action in flight per environment id. */
	busy: Record<string, "stop" | "start" | "rename" | "delete">;
	/** The server said the background sign-in is gone. */
	signInAgain: boolean;
	/** The user tried to create one while it was: the notice shows even with no environment yet. */
	signInAsked: boolean;
}

export const cloud = $state<CloudState>({
	loaded: false,
	enabled: false,
	reason: null,
	limit: 3,
	used: 0,
	gatewayAccess: { available: true, reason: null },
	environments: [],
	pending: [],
	busy: {},
	signInAgain: false,
	signInAsked: false,
});

const FAST_MS = 2500;
const SLOW_EVERY = 6; // ticks: about 15 s while nothing is on its way up
let stopPoll: (() => void) | null = null;
let stopResume: (() => void) | null = null;
let refCount = 0;
let ticks = 0;
let epoch = 0;
let pendingSeq = 0;
/** Reads not answered yet. A newer read discards an older one's answer, so a timer must not start
 * one over another: a slow host would then never be heard. */
let reading = 0;

onCodeReauth(clearCloud);

/** Sign-out or another account: forget everything. */
export function clearCloud(): void {
	epoch += 1;
	cloud.loaded = false;
	cloud.enabled = false;
	cloud.reason = null;
	cloud.environments = [];
	cloud.pending = [];
	cloud.busy = {};
	cloud.signInAgain = false;
	cloud.signInAsked = false;
	cloud.used = 0;
}

/** An environment is on its way up: poll fast until it is ready (or failed, or stopped). */
export function cloudInMotion(): boolean {
	return cloud.pending.length > 0 || cloud.environments.some((e) => e.state === "starting");
}

/** An answer that is not the shape the server gives (a proxy's page, an older server) never reaches the panel's state. */
function apply(env: EnvironmentView[] | undefined, limit: number | undefined) {
	if (!Array.isArray(env)) return;
	limit = typeof limit === "number" ? limit : cloud.limit;
	const ready = new Set(cloud.environments.filter((e) => e.state === "ready").map((e) => e.id));
	cloud.environments = env;
	cloud.limit = limit;
	cloud.used = env.length;
	// An environment that has just become ready is a machine now: show its row without waiting for
	// the machine list's own poll.
	if (env.some((e) => e.state === "ready" && !ready.has(e.id))) void refreshCodeDevices();
}

/** Re-read the environments (live) and, when asked, what the server allows this user. */
export async function refreshCloud(opts: { availability?: boolean } = {}): Promise<void> {
	if (codeReauth.required) return;
	const mine = ++epoch;
	reading += 1;
	try {
		const full = opts.availability || !cloud.loaded;
		if (!full && !cloud.enabled) return;
		const list = await loadCloud();
		if (mine !== epoch) return;
		if (full) {
			// Not an availability answer at all: leave the feature hidden.
			if (typeof list?.enabled !== "boolean") return;
			cloud.enabled = list.enabled;
			cloud.reason = list.reason;
			cloud.gatewayAccess = list.gatewayAccess;
			cloud.signInAgain = list.enabled && list.gatewayAccess.reason === "sign_in_again";
			if (!cloud.signInAgain) cloud.signInAsked = false;
			cloud.limit = list.limit;
			cloud.used = list.used;
		}
		apply(list.environments, list.limit);
	} catch (err) {
		// A refusal (the feature is off for this account, or no coding agents): hide it quietly.
		if (err instanceof CloudApiError && (err.status === 404 || err.status === 403)) {
			if (mine === epoch) {
				cloud.enabled = false;
				cloud.environments = [];
			}
		}
		// Anything else is transient: keep what is shown; the next tick asks again.
	} finally {
		reading -= 1;
		if (mine === epoch) cloud.loaded = true;
	}
}

/** Call from `onMount`; call the returned function on cleanup. One interval however many consumers. */
export function useCloudPoll(): () => void {
	refCount += 1;
	if (refCount === 1) {
		void refreshCloud({ availability: true });
		ticks = 0;
		stopPoll = visibleInterval(() => {
			if (reading) return;
			ticks += 1;
			if (!cloud.enabled) {
				if (ticks % SLOW_EVERY === 0) void refreshCloud({ availability: true });
				return;
			}
			if (cloudInMotion() || ticks % SLOW_EVERY === 0) void refreshCloud();
		}, FAST_MS);
		stopResume = onAppResume(() => void refreshCloud({ availability: true }));
	}
	return () => {
		refCount = Math.max(0, refCount - 1);
		if (refCount === 0) {
			stopPoll?.();
			stopResume?.();
			stopPoll = null;
			stopResume = null;
		}
	};
}

/** Says what a create or an action ran into, in a message that goes away by itself. */
function fail(err: unknown): void {
	if (err instanceof CloudApiError && err.code === "sign_in_again") {
		cloud.signInAgain = true;
		cloud.signInAsked = true;
		return;
	}
	errorToast.set(err instanceof Error ? err.message : String(err));
}

/** Make an environment. Resolves with the new one, or null when it failed (the user has been told why). */
export async function createCloud(name?: string): Promise<EnvironmentView | null> {
	if (cloud.signInAgain) {
		cloud.signInAsked = true;
		return null;
	}
	if (cloud.used >= cloud.limit) {
		errorToast.set(
			`${m["code.cloud.limit"]({ used: cloud.used, limit: cloud.limit })}. ${m["code.cloud.limit_hint"]()}`
		);
		return null;
	}
	const key = `pending-${++pendingSeq}`;
	// The name it will get, so the card shows it from the first moment: the lowest free place.
	const taken = new Set(cloud.environments.map((e) => e.slot));
	let slot = 1;
	while (taken.has(slot)) slot++;
	cloud.pending = [...cloud.pending, { key, name: name ?? cloudDefaultName(slot) }];
	// The server inserts the row before it asks the manager: poll while the create is waiting, so
	// the card moves on from "creating" the moment the container is up.
	const poll = setInterval(() => {
		if (!reading) void refreshCloud();
	}, FAST_MS);
	try {
		const env = await createEnvironment(name);
		await refreshCloud({ availability: true });
		return env;
	} catch (err) {
		fail(err);
		await refreshCloud({ availability: true });
		return null;
	} finally {
		clearInterval(poll);
		cloud.pending = cloud.pending.filter((p) => p.key !== key);
	}
}

async function run(
	id: string,
	kind: "stop" | "start" | "rename" | "delete",
	call: () => Promise<unknown>
): Promise<boolean> {
	if (cloud.busy[id]) return false;
	cloud.busy = { ...cloud.busy, [id]: kind };
	try {
		await call();
		await refreshCloud({ availability: true });
		void refreshCodeDevices();
		return true;
	} catch (err) {
		fail(err);
		await refreshCloud();
		return false;
	} finally {
		const rest = { ...cloud.busy };
		delete rest[id];
		cloud.busy = rest;
	}
}

export const stopCloud = (id: string) => run(id, "stop", () => stopEnvironment(id));
export const startCloud = (id: string) => run(id, "start", () => startEnvironment(id));
/**
 * Restart to update: stop, then start. A start makes a fresh container from the manager's current
 * image on the same volume, so this is how an environment gets a newer galopin; its files stay.
 */
export async function restartCloud(id: string): Promise<boolean> {
	return (await stopCloud(id)) && (await startCloud(id));
}
export const renameCloud = (id: string, name: string) =>
	run(id, "rename", () => renameEnvironment(id, name));
/**
 * C239 was reported three times and never reproduced. If a delete has not settled after this long,
 * say what the page looks like (once, in the console), so the next report carries the evidence.
 */
const DELETE_SETTLE_MS = 5000;
function warnIfDeleteHangs(id: string): () => void {
	const timer = setTimeout(() => {
		if (typeof document === "undefined") return;
		const lock = (el: Element) => getComputedStyle(el).pointerEvents;
		console.warn("cloud delete: not settled after 5 s", {
			id,
			busy: cloud.busy[id] ?? null,
			environments: cloud.environments.length,
			bodyPointerEvents: lock(document.body),
			bodyOverflow: document.body.style.overflow,
			inert: document.querySelectorAll("[inert]").length,
			overlays: document.querySelectorAll("[data-dialog-overlay],[data-menu-content]").length,
			url: location.pathname + location.search,
		});
	}, DELETE_SETTLE_MS);
	return () => clearTimeout(timer);
}
export async function deleteCloud(id: string): Promise<boolean> {
	const stop = warnIfDeleteHangs(id);
	try {
		return await run(id, "delete", () => deleteEnvironment(id));
	} finally {
		stop();
	}
}

/** The environment a machine row is, by the device's `cloudEnvironmentId`. */
export function cloudFor(environmentId: string | undefined): EnvironmentView | undefined {
	return environmentId ? cloud.environments.find((e) => e.id === environmentId) : undefined;
}
