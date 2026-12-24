<script lang="ts">
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import { browser } from "$app/env";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";
	import { onMount } from "svelte";
	import { get } from "svelte/store";
	import { loading } from "#lib/stores/loading.ts";
	import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import {
		useActiveGenerationsStore,
		type ParkedTurnStatus,
	} from "#lib/stores/activeGenerations.svelte.ts";
	import { useNotificationsStore } from "#lib/stores/notifications.svelte.ts";
	import type { GenerationStatus } from "#lib/types/Generation.ts";

	const convsStore = useConversationsStore();
	const activeGenerations = useActiveGenerationsStore();
	const notifications = useNotificationsStore();

	interface RunningEntry {
		conversationId: string;
		title: string;
	}
	interface EndedEntry {
		conversationId: string;
		title: string;
		status: GenerationStatus;
	}
	interface ParkedEntry {
		conversationId: string;
		status: ParkedTurnStatus;
		/** Epoch ms after which a failed flag stops being shown. */
		expiresAt?: number;
	}

	// While a run this tab started is still registering, keep looking this often; its DB
	// record can lag $loading, which won't re-fire to reopen us.
	const REOPEN_WHILE_LOADING_MS = 2_000;

	let source: EventSource | null = null;
	let reopenTimer: ReturnType<typeof setTimeout> | undefined;

	function open() {
		if (!browser || source) return;
		clearTimeout(reopenTimer);
		// Looking in on the open chat: each sync also says which message its latest turn answers in.
		const watched = page.params.id;
		const query = watched ? `?conv=${encodeURIComponent(watched)}` : "";
		const es = new EventSource(`${base}/api/v2/generations/live${query}`);
		source = es;

		es.addEventListener("sync", (event) => {
			let payload: {
				running: RunningEntry[];
				ended: EndedEntry[];
				parked?: ParkedEntry[];
				latest?: { conversationId: string; messageId: string };
				waiting?: { conversationId: string; ids: string[] };
			};
			try {
				payload = JSON.parse((event as MessageEvent).data);
			} catch {
				return;
			}

			if (payload.latest) {
				activeGenerations.setLatest(payload.latest.conversationId, payload.latest.messageId);
			}
			if (payload.waiting) {
				activeGenerations.setWaiting(payload.waiting.conversationId, payload.waiting.ids.join());
			}
			activeGenerations.setRunning(payload.running.map((run) => run.conversationId));
			activeGenerations.setParked(payload.parked ?? []);
			for (const run of payload.running) {
				if (run.title) convsStore.update(run.conversationId, { title: run.title });
			}
			for (const done of payload.ended) {
				if (done.title) {
					convsStore.update(done.conversationId, {
						title: done.title,
						updatedAt: new Date(),
						lastActivityAt: new Date(),
					});
				}
				// The viewed conversation reports its own completion on the page; only toast
				// for one finishing in the background.
				if (done.conversationId !== page.params.id) {
					notifications.push({
						conversationId: done.conversationId,
						title: done.title,
						status: done.status,
					});
				}
			}
		});

		es.addEventListener("idle", onIdle);
	}

	// `idle` means nothing is running: close so we neither hold nor auto-reconnect an idle
	// connection (a plain lifetime-cap close does reconnect). But if this tab has a run
	// starting, keep looking until its record appears rather than stranding it untracked.
	function onIdle() {
		close();
		if (get(loading)) reopenTimer = setTimeout(open, REOPEN_WHILE_LOADING_MS);
	}

	function close() {
		clearTimeout(reopenTimer);
		source?.close();
		source = null;
	}

	// Failed flags expire client-side (see pruneExpired): the feed is closed by
	// the time their window lapses, so only a timer can retire them.
	const PRUNE_INTERVAL_MS = 60_000;

	// An idle feed is closed, so a turn the server starts on its own (a woken chat, a scheduled
	// run) into the conversation on screen would go unseen. While a conversation is open, the
	// tab is visible and nothing of this tab's is running, look again now and then: the feed
	// opens, reports the run if there is one, and closes itself two ticks after the last.
	// Spacing grows while nothing turns up; it starts over on a return to the tab or another chat.
	const LOOK_AGAIN_MS = [5_000, 10_000, 20_000, 30_000];
	let lookStep = 0;
	let lookTimer: ReturnType<typeof setTimeout> | undefined;

	function scheduleLook() {
		clearTimeout(lookTimer);
		if (!browser || document.hidden || !page.params.id) return;
		const wait = LOOK_AGAIN_MS[Math.min(lookStep, LOOK_AGAIN_MS.length - 1)];
		lookTimer = setTimeout(() => {
			if (!document.hidden && page.params.id && !get(loading) && !source) {
				lookStep += 1;
				open();
			}
			scheduleLook();
		}, wait);
	}

	function restartLooking() {
		lookStep = 0;
		scheduleLook();
	}

	$effect(() => {
		void page.params.id;
		restartLooking();
	});

	onMount(() => {
		document.addEventListener("visibilitychange", restartLooking);
		// Catch runs already in flight (e.g. started elsewhere before this load).
		open();
		const stopPrune = visibleInterval(() => activeGenerations.pruneExpired(), PRUNE_INTERVAL_MS);
		return () => {
			document.removeEventListener("visibilitychange", restartLooking);
			clearTimeout(lookTimer);
			stopPrune();
			close();
		};
	});

	// Reopen when a generation starts in this tab, so navigating away keeps it tracked.
	$effect(() => {
		if ($loading) open();
	});
</script>
