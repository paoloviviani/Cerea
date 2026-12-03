/**
 * The explorer's live refresh (ADR 0135): one EventSource on the workspace's
 * `files-events` stream while the panel is visible, and none while it is not.
 *
 * The notices are lossy (PROTOCOL.md §9.5), so every (re)connection calls
 * `onOpen`: the caller re-lists what it shows, then relies on `onChange`. A
 * stream the server ended (the machine link dropped, the 30 minute cap) or
 * refused is reopened after a pause that starts at 2 s and grows to a minute:
 * EventSource's own reconnect is turned off so that a refusal never spins.
 */
import { workspaceFilesEventsUrl } from "$lib/codeApi";

export interface FileChange {
	paths: string[];
	/** Too many to name: refresh everything. */
	overflow: boolean;
}

export interface FileWatchOptions {
	deviceId: string;
	workspaceId: string;
	/** Folders (or files, which stand for their folder) to watch; at most 64. */
	paths: string[];
	onChange: (change: FileChange) => void;
	/** The stream is live: the moment to re-list what is shown. */
	onOpen?: () => void;
}

const FIRST_RETRY_MS = 2000;
const MAX_RETRY_MS = 60_000;

/** Starts watching; returns the stop function. */
export function watchWorkspaceFiles(options: FileWatchOptions): () => void {
	if (typeof document === "undefined" || typeof EventSource === "undefined") return () => undefined;
	let source: EventSource | null = null;
	let retry: ReturnType<typeof setTimeout> | null = null;
	let delay = FIRST_RETRY_MS;
	let stopped = false;

	const close = () => {
		source?.close();
		source = null;
		if (retry !== null) clearTimeout(retry);
		retry = null;
	};

	const open = () => {
		if (stopped || document.hidden || source) return;
		const es = new EventSource(
			workspaceFilesEventsUrl(options.deviceId, options.workspaceId, options.paths)
		);
		source = es;
		es.addEventListener("ready", () => {
			delay = FIRST_RETRY_MS;
			options.onOpen?.();
		});
		es.addEventListener("changed", (event) => {
			try {
				const data = JSON.parse((event as MessageEvent<string>).data) as {
					paths?: string[];
					overflow?: boolean;
				};
				options.onChange({ paths: data.paths ?? [], overflow: data.overflow === true });
			} catch {
				// Not ours to read: the next reconnect re-lists.
			}
		});
		es.onerror = () => {
			// EventSource would reconnect by itself, at its own pace and into a
			// refusal; take over so a 403 is final and a drop backs off.
			es.close();
			if (source === es) source = null;
			if (stopped || document.hidden) return;
			retry = setTimeout(() => {
				retry = null;
				open();
			}, delay);
			delay = Math.min(delay * 2, MAX_RETRY_MS);
		};
	};

	const onVisibility = () => {
		if (document.hidden) close();
		else open();
	};
	document.addEventListener("visibilitychange", onVisibility);
	open();
	return () => {
		stopped = true;
		document.removeEventListener("visibilitychange", onVisibility);
		close();
	};
}
