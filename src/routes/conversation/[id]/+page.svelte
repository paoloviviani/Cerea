<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import ChatWindow from "#lib/components/chat/ChatWindow.svelte";
	import { consumePendingFiles } from "#lib/utils/pendingFiles.ts";
	import { isAborted } from "#lib/stores/isAborted.ts";
	import { onDestroy, onMount, tick, untrack } from "svelte";
	import { navigating, page } from "$app/state";
	import {
		clearDeviceLocation,
		currentDeviceLocation,
		requestDeviceLocation,
	} from "#lib/utils/deviceLocation.ts";

	import { beforeNavigate, goto } from "$app/navigation";
	import {
		chatDraftKey,
		keepUnsentSendAsDraft,
		restoresSendText,
		writeComposerDraft,
	} from "#lib/utils/composerDraft.ts";
	import { UrlDependency } from "#lib/types/UrlDependency.ts";
	import { safeInvalidate } from "#lib/utils/safeInvalidate.ts";
	import { PARENT_NOT_FOUND_MESSAGE } from "#lib/utils/sendRefusals.ts";
	import { base } from "#lib/utils/base.ts";
	import { ERROR_MESSAGES, error } from "#lib/stores/errors.ts";
	import { keepChat, markAbandonedFirstChat } from "#lib/stores/abandonedChat.ts";
	import { findCurrentModel } from "#lib/utils/models.ts";
	import type { Message } from "#lib/types/Message.ts";
	import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import file2base64 from "#lib/utils/file2base64.ts";
	import { isAudioAttachmentMime } from "#lib/constants/mime.ts";
	import { addChildren } from "#lib/utils/tree/addChildren.ts";
	import { addSibling } from "#lib/utils/tree/addSibling.ts";
	import {
		fetchMessageUpdates,
		SendRefusedError,
		resolveStreamingMode,
		applyStreamingMode,
	} from "#lib/utils/messageUpdates.ts";
	import { answeredReply } from "#lib/stores/answeredReply.ts";
	import { consumeMessageUpdates } from "#lib/utils/consumeMessageUpdates.ts";
	import { v4 } from "uuid";
	import { useSettingsStore } from "#lib/stores/settings.ts";
	import { browser } from "$app/env";
	import { reattachStream, type FollowEnd } from "#lib/utils/reattachStream.ts";
	import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
	import type { ApiMessage } from "#lib/api/v3/messages.ts";
	import type { TreeNode, TreeId } from "#lib/utils/tree/tree.d.ts";
	import "katex/dist/katex.min.css";
	import { updateDebouncer } from "#lib/utils/updates.ts";
	import { loading } from "#lib/stores/loading.ts";
	import { useActiveGenerationsStore } from "#lib/stores/activeGenerations.svelte.ts";
	import { streamStart } from "#lib/utils/haptics.ts";
	import { requireAuthUser } from "#lib/utils/auth.ts";
	import {
		isAssistantGenerationTerminal,
		isConversationGenerationActive,
		isTurnSubscribable,
		createReattachGuard,
		streamErrorOf,
		turnStateOf,
	} from "#lib/utils/generationState.ts";
	import { noteServerNow } from "#lib/utils/clockSkew.svelte.ts";
	import { trackAttachmentSource } from "#lib/utils/execution/attachmentMounts.svelte.ts";
	import { prunedVersions } from "#lib/stores/prunedVersions.svelte.ts";
	import { subAgentMarks } from "#lib/stores/subAgentMarks.svelte.ts";

	let { data } = $props();

	// Obtain the conversations store during component init (context must be read
	// synchronously, not inside async callbacks or event handlers).
	const convsStore = useConversationsStore();
	const activeGenerations = useActiveGenerationsStore();

	let convId = $derived(page.params.id ?? "");
	let pending = $state(false);
	/** A fresh send's text, bound down to ChatWindow when its send fails. */
	let sendFailedText: string | null = $state(null);
	/** The server's message when a send was refused with 410: the chat's model is gone. */
	let modelGoneMessage: string | null = $state(null);
	let initialRun = true;
	// Conversation-scoped stop tombstone. A boolean reset on page.params.id
	// changes resurrects the generating UI: invalidation reassigns page.params,
	// which clears the flag while the stopped conversation's snapshot is still
	// non-terminal, flipping $loading back on. Keying the tombstone by
	// conversation id makes it survive invalidations; it expires when a new
	// generation starts in this conversation.
	let stopRequestedFor: string | null = $state(null);
	/** The last Stop's request (`done` is false when every attempt failed) and the run it was for. */
	let pendingStop:
		| {
				chat: string;
				generationId: string | undefined;
				messageId: string | undefined;
				done: Promise<boolean>;
		  }
		| undefined;
	/** The page was left for good: a wait that ends now must not send or poll. */
	let destroyed = false;
	onDestroy(() => (destroyed = true));
	/** What one `writeMessage` call owns. It belongs to its chat, whatever is on screen later. */
	type Send = {
		chat: string;
		/** Sent with the request and echoed by Stop, so the server can clamp the stopped reply. */
		generationId: string;
		/** The text to keep as the chat's draft; null once it is in the thread or back in a box. */
		text: string | null;
		/** It takes files from the composer, which empties when the chat changes. */
		hasFiles: boolean;
		/** Waiting for the last turn's refresh. */
		waiting: boolean;
		posted: boolean;
		/** The user left the chat: nothing more is posted or shown for it. */
		left: boolean;
	};
	const sends = new Set<Send>();
	/** The send that owns the shared stream state (`$loading`, `pending`, the abort controller). */
	let owner: Send | undefined;
	/** The composer's text, bound up from ChatWindow. */
	let draft = $state("");
	let messageUpdatesAbortController = new AbortController();
	// Active reattach to a run this tab did not start. Aborted on navigation, stop, and
	// conversation change.
	let reattachController: AbortController | undefined;
	// A re-attach that ends with nothing new must not re-run at once (see createReattachGuard).
	const reattachGuard = createReattachGuard();
	let reattachRetryTimer: ReturnType<typeof setTimeout> | undefined;
	/** The reply `reattachController` follows. */
	let followed: Message | undefined;
	/** Its id, for `$loading`: an answer can carry on a reply that is not the last one. */
	let followedId = $state<string>();
	/** The number of the last event the followed reply's drawn text is from: what Stop names. */
	let drawn: { messageId: string; eventNumber: number | undefined } | undefined;
	/** A reply whose stream was refused: not followed again until a reload replaces the object. */
	let refused: Message | undefined;
	let refusals = 0;
	/** A reply an answer given here carries on, which need not be the last one. */
	let answeredMessageId: string | undefined;

	let files: File[] = $state([]);
	// Attachments that were not sent do not follow the user into another chat.
	let filesForConv = untrack(() => page.params.id);
	$effect(() => {
		if (filesForConv === page.params.id) return;
		filesForConv = page.params.id;
		files = [];
	});

	// Bases attached to THIS conversation, seeded from the page data and edited
	// optimistically by the composer (each toggle PATCHes immediately). The
	// seed re-reads only when the conversation changes: an invalidation of the
	// same conversation must not clobber a toggle this tab just made, whose
	// PATCH has already landed server-side.
	let knowledgeBases: { id: string; name: string }[] = $state(
		untrack(() => data.knowledgeBases ?? [])
	);
	let knowledgeBasesForConv: string | null = $state(null);
	$effect(() => {
		if (knowledgeBasesForConv !== page.params.id) {
			knowledgeBasesForConv = page.params.id ?? null;
			knowledgeBases = data.knowledgeBases ?? [];
		}
	});

	// Tool-approval policy for THIS conversation (ADR 0075): the chat override
	// wins, else the user's setting, else `manual`. Same seeding discipline as
	// the bases above — the settings-store fallback is corrected once the
	// store is available, in the effect declared near it.
	let autoApproveTools: boolean = $state(
		untrack(() => data.toolApprovalOverride === "always-allow")
	);
	let toolApprovalForConv: string | null = $state(null);

	// "From this device": read a fresh position whenever a chat is opened, so
	// the turn carries a current one. Asks the browser only in that mode.
	$effect(() => {
		void page.params.id;
		if ($settings.locationMode === "device") void requestDeviceLocation();
		else clearDeviceLocation();
	});

	function createMessagesPath<T>(messages: TreeNode<T>[], msgId?: TreeId): TreeNode<T>[] {
		if (initialRun) {
			if (!msgId && page.url.searchParams.get("leafId")) {
				msgId = page.url.searchParams.get("leafId") as string;
			}
			if (!msgId && browser && localStorage.getItem("leafId")) {
				msgId = localStorage.getItem("leafId") as string;
			}
			initialRun = false;
		}

		const msg = messages.find((msg) => msg.id === msgId) ?? messages.at(-1);
		if (!msg) return [];
		// ancestor path
		const { ancestors } = msg;
		const path = [];
		if (ancestors?.length) {
			for (const ancestorId of ancestors) {
				const ancestor = messages.find((msg) => msg.id === ancestorId);
				if (ancestor) {
					path.push(ancestor);
				}
			}
		}

		// push the node itself in the middle
		path.push(msg);

		// children path
		let childrenIds = msg.children;
		while (childrenIds?.length) {
			let lastChildId = childrenIds.at(-1);
			const lastChild = messages.find((msg) => msg.id === lastChildId);
			if (lastChild) {
				path.push(lastChild);
			}
			childrenIds = lastChild?.children;
		}

		return path;
	}

	function createMessagesAlternatives<T>(messages: TreeNode<T>[]): TreeId[][] {
		const alternatives = [];
		for (const message of messages) {
			if (message.children?.length) {
				alternatives.push(message.children);
			}
		}
		return alternatives;
	}

	// An answer to an approval or a question: the server carries the reply on, and this page only
	// follows it. The stream of a reply that waits is open already; where none is (it was refused,
	// or the reply had ended for this page), reading the chat again brings it back.
	$effect(() => {
		const answered = $answeredReply;
		if (!answered || answered.conversationId !== convId || !showing(convId)) return;
		answeredReply.set(null);
		untrack(() => {
			answeredMessageId = answered.messageId;
			// An answer after a Stop starts the chat's work again.
			if (stopRequestedFor === answered.conversationId) {
				stopRequestedFor = null;
				$isAborted = false;
			}
			// One stream at a time: the last reply's gives way, and comes back when this one ends.
			if (!owner && reattachController && followed?.id !== answered.messageId) {
				reattachController.abort();
				reattachController = undefined;
			}
			if (!owner && !reattachController) void safeInvalidate(UrlDependency.Conversation);
		});
	});

	/**
	 * Whether chat `id` is on screen and staying (this page is reused between chats, and
	 * `page.params` changes only once the next chat has loaded).
	 */
	const showing = (id: string) =>
		!destroyed &&
		page.params.id === id &&
		(!navigating.to || navigating.to.params?.id === page.params.id);

	/** Puts a send's unsent text in its chat's draft, and in the box when that chat is on screen. */
	function keepText(send: Send) {
		if (!send.text) return;
		const here = !destroyed && page.params.id === send.chat;
		const kept = keepUnsentSendAsDraft(
			chatDraftKey(send.chat),
			send.text,
			here && draft ? draft : undefined
		);
		if (here) draft = kept;
		send.text = null;
	}

	/**
	 * A send the server did not take: its text goes back in the box. ChatWindow keeps what was
	 * typed since over `sendFailedText`, so a box with text takes it ahead instead.
	 */
	function giveBack(send: Send) {
		if (draft) return keepText(send);
		sendFailedText = send.text;
		send.text = null;
	}

	/** A send that ends unsent because the user moved on: keep its text, say what was lost. */
	function holdBack(send: Send) {
		keepText(send);
		if (send.hasFiles) $error = m["chat.page.attachments_not_kept"]();
		send.hasFiles = false;
	}

	/** Frees the shared stream state, unless a newer send owns it by now. */
	function release(send: Send) {
		if (owner !== send) return;
		owner = undefined;
		pending = false;
	}

	// The post-turn refresh of the load data. Message ids are stable since C156 (the server
	// stores the ids this tab proposes), so a send in that gap names a parent the server
	// holds. The wait stays only because that refresh replaces `messages` wholesale: one
	// landing while a new send streams would drop its in-flight messages. It also still
	// covers a server older than this tab, which mints its own ids (then the 409 re-sync).
	// Kept per chat: a send in one chat never waits for another's refresh.
	const postTurnSyncs = new Map<string, Promise<void>>();
	/** How long a send waits for that refresh; the server's 409 covers anything still stale. */
	const POST_TURN_SYNC_WAIT_MS = 5000;
	async function waitForPostTurnSync(sync: Promise<void>) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			sync.catch(() => {}),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, POST_TURN_SYNC_WAIT_MS);
			}),
		]);
		clearTimeout(timer);
	}

	/**
	 * The message a send names, in the ids the server holds. A click made before the refresh
	 * captured an id this tab minted; the same position and role in the synced branch is the
	 * same message. Without a match the id goes as it is and the server's 409 asks for a sync.
	 */
	function serverIdFor(
		id: string | undefined,
		before: { index: number; from: string } | undefined
	): string | undefined {
		if (!id || !before || messages.some((message) => message.id === id)) return id;
		const candidate = createMessagesPath(messages)[before.index];
		return candidate && candidate.from === before.from ? candidate.id : id;
	}

	async function writeMessage({
		prompt,
		messageId: explicitMessageId,
		isRetry = false,
		dictated = false,
		resentAfterSync = false,
		staleAt,
		automatic = false,
		resendFiles,
	}: {
		prompt?: string;
		/** Some of the prompt was spoken (see `Message.dictated`). */
		dictated?: boolean;
		messageId?: string;
		isRetry?: boolean;
		/** Set on the single automatic re-send after the server asked this tab to sync. */
		resentAfterSync?: boolean;
		/** Where the named message sat in the branch when it was clicked (see serverIdFor). */
		staleAt?: { index: number; from: string };
		/** The app wrote the prompt: it never goes in the composer. */
		automatic?: boolean;
		/** The re-send's attachments: the ones the first send took. */
		resendFiles?: File[];
	}): Promise<void> {
		const sendConvId = convId;
		// This send's attachments: any added while it waits belong to the next message. A retry,
		// or an edit takes none: what is in the composer is for the next message.
		const sendFiles = isRetry ? [] : (resendFiles ?? [...(files ?? [])]);
		const send: Send = {
			chat: sendConvId,
			generationId: v4(),
			text: prompt && !automatic && restoresSendText({ prompt, isRetry }) ? prompt : null,
			hasFiles: sendFiles.length > 0,
			waiting: false,
			posted: false,
			left: false,
		};
		const gone = () => send.left || !showing(sendConvId);
		/** The user left before the request went out. */
		const keepForLater = () => holdBack(send);
		// Wait for the refresh the last turn started, then take the parent from what it
		// loaded: the send is the click's, only its parent id waits for the server's ids.
		// Only one send waits at a time: the same text again is a double Enter, and any
		// other message goes back in the box.
		const branch = messagesPath;
		const at = explicitMessageId
			? branch.findIndex((message) => message.id === explicitMessageId)
			: -1;
		const before = staleAt ?? (at >= 0 ? { index: at, from: branch[at].from } : undefined);
		const earlierSync = postTurnSyncs.get(sendConvId);
		const waiting = [...sends].find((s) => s.chat === sendConvId && s.waiting && !s.left);
		if (earlierSync && waiting) {
			if (!send.text || send.text === waiting.text) return;
			// The composer empties its box as soon as this function first yields.
			await tick();
			keepText(send);
			return;
		}
		sends.add(send);
		if (earlierSync) {
			send.waiting = true;
			await waitForPostTurnSync(earlierSync);
			send.waiting = false;
			if (gone()) {
				sends.delete(send);
				return keepForLater();
			}
		}
		explicitMessageId = serverIdFor(explicitMessageId, before);
		const messageId = explicitMessageId ?? messagesPath.at(-1)?.id ?? undefined;
		let resyncAndResend = false;
		modelGoneMessage = null;
		// Retrying in place makes this chat the user's again.
		if (isRetry) keepChat(sendConvId);
		// True once the server accepted the request and its reply stream is
		// open: from then on the message is in the thread, whatever happens to
		// the stream.
		let accepted = false;
		try {
			stopRequestedFor = null;
			$isAborted = false;
			$loading = true;
			pending = true;
			owner = send;
			// This tab may hold an open turn subscription (e.g. through an
			// awaiting-input park). The POST response carries the new reply's
			// updates; nothing else may be drawing meanwhile.
			reattachController?.abort();
			reattachController = undefined;
			// Create the controller before any await: a Stop click during file
			// encoding or MCP hydration must abort THIS request, not whichever
			// stale controller a previous generation left behind.
			messageUpdatesAbortController = new AbortController();
			const base64Files = await Promise.all(
				sendFiles.map((file) =>
					// Every file travels as binary form data: base64 would add a third, and
					// a 30 MB file would be copied as a 40 MB string on each side. Audio
					// carries no base64 at all; the rest keep it only for the message on
					// screen (its preview and download before the page reloads).
					isAudioAttachmentMime(file.type, file.name)
						? Promise.resolve({
								type: "base64" as const,
								value: "",
								mime: file.type,
								name: file.name,
								binary: file,
							})
						: file2base64(file).then((value) => ({
								type: "base64" as const,
								value,
								mime: file.type,
								name: file.name,
								binary: file,
							}))
				)
			);

			// Left while the files were read: the messages on screen are another chat's.
			if (gone()) return keepForLater();

			// The ids this send gives the messages it creates; the server stores exactly these
			// (C156), so the thread needs no swap for the server's after the turn.
			const userMessageId = v4();
			const assistantMessageId = v4();
			let sentUserId: string | undefined;
			let sentAssistantId: string | undefined;
			let messageToWriteToId: Message["id"] | undefined = undefined;
			// used for building the prompt, subtree of the conversation that goes from the latest message to the root

			if (isRetry && messageId) {
				// two cases, if we're retrying a user message with a newPrompt set,
				// it means we're editing a user message
				// if we're retrying on an assistant message, newPrompt cannot be set
				// it means we're retrying the last assistant message for a new answer

				const messageToRetry = messages.find((message) => message.id === messageId);

				if (!messageToRetry) {
					$error = m["chat.page.not_found"]();
				}

				if (messageToRetry?.from === "user" && prompt) {
					// add a sibling to this message from the user, with the alternative prompt
					// add a children to that sibling, where we can write to
					const newUserMessageId = addSibling(
						{
							messages,
							rootMessageId,
						},
						{
							from: "user",
							content: prompt,
							files: messageToRetry.files,
							...(messageToRetry.dictated ? { dictated: true } : {}),
						},
						messageId,
						userMessageId
					);
					messageToWriteToId = addChildren(
						{
							messages,
							rootMessageId,
						},
						{ from: "assistant", content: "", oneVersionPerTurn: true },
						newUserMessageId,
						assistantMessageId
					);
					sentUserId = userMessageId;
					sentAssistantId = assistantMessageId;
				} else if (messageToRetry?.from === "assistant") {
					// we're retrying an assistant message, to generate a new answer
					// just add a sibling to the assistant answer where we can write to
					messageToWriteToId = addSibling(
						{
							messages,
							rootMessageId,
						},
						{ from: "assistant", content: "", oneVersionPerTurn: true },
						messageId,
						assistantMessageId
					);
					sentAssistantId = assistantMessageId;
				}
			} else {
				// just a normal linear conversation, so we add the user message
				// and the blank assistant message back to back
				const newUserMessageId = addChildren(
					{
						messages,
						rootMessageId,
					},
					{
						from: "user",
						content: prompt ?? "",
						files: base64Files,
						...(dictated ? { dictated: true } : {}),
					},
					messageId,
					userMessageId
				);

				if (!rootMessageId) {
					rootMessageId = newUserMessageId;
				}

				messageToWriteToId = addChildren(
					{
						messages,
						rootMessageId,
					},
					{
						from: "assistant",
						content: "",
						oneVersionPerTurn: true,
					},
					newUserMessageId,
					assistantMessageId
				);
				sentUserId = userMessageId;
				sentAssistantId = assistantMessageId;
			}

			const userMessage = messages.find((message) => message.id === messageId);
			const messageToWriteTo = messages.find((message) => message.id === messageToWriteToId);
			if (!messageToWriteTo) {
				throw new Error(m["chat.page.write_target_missing"]());
			}

			const streamingMode = resolveStreamingMode($settings);

			send.posted = true;
			const messageUpdatesIterator = await fetchMessageUpdates(
				sendConvId,
				{
					base,
					inputs: prompt,
					messageId,
					isRetry,
					dictated,
					...(sentUserId ? { userMessageId: sentUserId } : {}),
					...(sentAssistantId ? { assistantMessageId: sentAssistantId } : {}),
					generationId: send.generationId,
					files: isRetry ? userMessage?.files : base64Files,
					timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
					// Only while the person chose "From this device"; never otherwise.
					location: $settings.locationMode === "device" ? currentDeviceLocation() : undefined,
					streamingMode,
				},
				messageUpdatesAbortController.signal
			).catch((err) => {
				// A user abort rejects the fetch; that is not an error worth a toast
				if (!$isAborted && !(err instanceof DOMException && err.name === "AbortError")) {
					// The server does not hold the parent this tab named: refresh below and
					// send once more, quietly (a second refusal is shown like any other).
					if (
						err instanceof SendRefusedError &&
						err.status === 409 &&
						err.message === PARENT_NOT_FOUND_MESSAGE &&
						!resentAfterSync
					) {
						resyncAndResend = true;
						return;
					}
					error.set(err.message);
					if (err instanceof SendRefusedError && err.status === 410) modelGoneMessage = err.message;
					// The server never accepted this send (a rejected POST or a
					// network failure before the stream opened): put a fresh
					// send's text back, like every never-accepted path. Aborts
					// stay out, and retries already live in the thread.
					if (!send.left && send.text) giveBack(send);
				}
			});
			if (messageUpdatesIterator === undefined) return;
			accepted = true;
			send.text = null;

			// Clear only attachments this send actually consumed: a direct fix
			// request (artifact "ask to fix") empties `files` around its call and
			// restores the user's queued attachments right after, and an
			// unconditional clear here would wipe that restored queue.
			if (base64Files.length > 0 && !send.left) {
				files = files.filter((file) => !sendFiles.includes(file));
			}
			send.hasFiles = false;

			await consumeMessageUpdates(messageUpdatesIterator, messageToWriteTo, {
				streamingMode,
				maxUpdateTime: updateDebouncer.maxUpdateTime,
				isAborted: () => $isAborted,
				onAbort: () => messageUpdatesAbortController.abort(),
				onStreamStart: () => {
					if (pending) streamStart();
					pending = false;
				},
				onTitle: (title) => convsStore.update(sendConvId, { title }),
				onTurnState: (update) => {
					noteServerNow(update.serverNow);
				},
				onError: (update) => {
					if (
						update.statusCode === 401 &&
						typeof update.message === "string" &&
						/oauth authorization|has been revoked|requested scopes/i.test(update.message)
					) {
						// The stored OAuth token was revoked or no longer matches scopes.
						// Restart the OAuth flow and return to this conversation afterwards.
						const next = encodeURIComponent(`${base}/conversation/${sendConvId}`);
						window.location.assign(`${base}/login?next=${next}`);
					}
					// Anything else is shown on the message itself (ChatMessage reads
					// the same status update): a toast would cover the composer.
				},
			});
			// A first send that died before any text arrived leaves an empty
			// chat; the home page removes it when the next one is created.
			if (
				!isRetry &&
				messages.length <= 2 &&
				!messageToWriteTo.content &&
				streamErrorOf(messageToWriteTo)
			) {
				markAbandonedFirstChat(sendConvId);
			}
		} catch (err) {
			if ($isAborted || (err instanceof DOMException && err.name === "AbortError")) {
				// User-initiated abort, not an error
			} else if (err instanceof Error && err.message.includes("overloaded")) {
				$error = m["chat.page.overloaded"]();
			} else if (err instanceof Error && err.message.includes("429")) {
				$error = ERROR_MESSAGES.rateLimited;
			} else if (err instanceof Error) {
				$error = err.message;
			} else {
				$error = ERROR_MESSAGES.default;
			}
			// A fresh send that never reached the model puts its text back
			// in the composer (ahead of anything typed since):
			// the optimistic message stays in the thread with its retry,
			// and the person gets an editable copy without retyping.
			// Retries and aborts never restore — their
			// content already lives in the thread. Nor does a send the server
			// accepted whose reply stream broke afterwards (a dropped
			// connection): the turn runs on and the message is sent, so
			// restoring it would leave a sent message in the box.
			if (!accepted && !send.left && send.text) giveBack(send);
			console.error(err);
		} finally {
			// The refresh below starts only after the stop bookkeeping, but the composer is
			// free from here: a send in between must wait for it too.
			let syncDone: () => void = () => {};
			const sync = new Promise<void>((resolve) => {
				syncDone = resolve;
			});
			postTurnSyncs.set(sendConvId, sync);
			// Aborted by leaving: what it had not handed over yet stays with its chat.
			if (send.left) holdBack(send);
			// The 409 re-send below still has the text to keep if the user leaves meanwhile.
			else if (!resyncAndResend) send.text = null;
			if (owner === send) $loading = false;
			release(send);
			try {
				// Wait for the stop request to complete before refreshing data,
				// so the abort marker is durably written before we poll for the
				// terminal state below.
				let stopFailed = false;
				let stoppedMessageId: string | undefined;
				const stop = pendingStop;
				if (stop?.chat === sendConvId && stop.generationId === send.generationId) {
					stoppedMessageId = stop.messageId;
					stopFailed = !(await stop.done);
					if (pendingStop === stop) pendingStop = undefined;
				}
				const stoppedHere = stopRequestedFor === sendConvId;
				// Only re-run the loads that actually need fresh data: the
				// conversation page (new messages) and the sidebar list
				// (updated title / updatedAt via client-owned store refresh).
				// Avoids the 5 redundant bootstrap requests (models, settings, user,
				// public-config, feature-flags) that a full invalidateAll() would trigger.
				// When this finally runs because beforeNavigate aborted the stream
				// ($isAborted set without a stop click), invalidating would cancel
				// that very navigation (e.g. the "New Chat" click that triggered
				// the abort) before the router even exposes it via `navigating`.
				// Skip the refresh: the destination page loads its own data.
				// A Stop that never reached the server is not a navigation: the turn still
				// runs there, and the refresh is what follows it again.
				const abortedByNavigation = $isAborted && !stoppedHere && !stopFailed;
				if (!abortedByNavigation && !gone()) {
					// stop-generating returns as soon as the abort marker is written,
					// NOT when the generating pod has persisted interrupted:true.
					// Invalidating right away would load a non-terminal snapshot that
					// wipes the optimistic interrupted flag and shows a stuck
					// streaming state. Wait (bounded) for the persisted state to
					// become terminal before refreshing.
					if (stoppedHere && stoppedMessageId) {
						await waitForTerminalPersist(sendConvId, stoppedMessageId);
					}
					await Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
					// Let the effect that copies the load data into `messages` run.
					await tick();
					// A no-op when that effect already re-attached.
					if (stopFailed) void reattachToRun();
				}
			} catch (err) {
				console.error(err);
			} finally {
				sends.delete(send);
				syncDone();
				if (postTurnSyncs.get(sendConvId) === sync) postTurnSyncs.delete(sendConvId);
			}
			// The server asked this tab to sync: one more send, from the synced tree. In the
			// finally because the early return above skips whatever follows it.
			if (resyncAndResend && gone()) {
				keepForLater();
			} else if (resyncAndResend) {
				await writeMessage({
					prompt,
					messageId: explicitMessageId,
					isRetry,
					resentAfterSync: true,
					staleAt: before,
					automatic,
					resendFiles: sendFiles,
				});
			}
		}
	}

	/** A reply the server is writing, wherever it is in the chat. */
	const isRunningReply = (reply: Message) =>
		reply.from === "assistant" &&
		reply.interrupted !== true &&
		turnStateOf(reply)?.state === "running";

	/**
	 * The reply to follow, one at a time: a running one first (the last, then the one an answer
	 * given here carries on, then any other), else one that answer may still carry on, else the last.
	 */
	function replyToFollow(): Message | undefined {
		const last = messages.findLast((m) => m.from === "assistant");
		if (isConversationGenerationActive(messages)) return last;
		const answered = messages.find((m) => m.id === answeredMessageId);
		if (answered && isRunningReply(answered)) return answered;
		const running = messages.findLast((m) => isRunningReply(m) && m.generationId);
		if (running) return running;
		return answered && isTurnSubscribable(answered) ? answered : last;
	}

	// Stream a turn this tab did not start (a returning tab, a second device, a run still
	// in flight at load) into its message via the shared consumer. Resumes at the message's
	// materialized cursor so no content is replayed twice. The subscription is keyed by the
	// TURN, not the producer: a parked wait keeps the same connection, and the sweeper's
	// resumed run continues the same sequence — there is no new identity to discover.
	async function reattachToRun() {
		if (!browser || owner || reattachController) return;
		const reply = replyToFollow();
		if (!reply || reply === refused || !reply.generationId || !isTurnSubscribable(reply)) {
			return;
		}

		// The server's turn state is the authority: a finished or failed turn is never
		// re-attached to, whatever the message's own updates say.
		const serverTurn = data.turnState;
		if (
			serverTurn?.messageId === reply.id &&
			(serverTurn.status === "done" || serverTurn.status === "failed")
		) {
			return;
		}

		const waitMs = reattachGuard.delayFor(reply, Date.now());
		if (waitMs > 0) {
			clearTimeout(reattachRetryTimer);
			reattachRetryTimer = setTimeout(reattachToRun, waitMs);
			return;
		}

		const controller = new AbortController();
		reattachController = controller;
		followed = reply;
		followedId = reply.id;
		const runConvId = convId;
		const streamingMode = resolveStreamingMode($settings);
		const eventNumber = reply.materializedSeq ?? 0;
		drawn = { messageId: reply.id, eventNumber };
		let end = "aborted" as FollowEnd;

		try {
			await consumeMessageUpdates(
				applyStreamingMode(
					reattachStream(runConvId, reply, controller.signal, (how) => (end = how)),
					streamingMode
				),
				reply,
				{
					streamingMode,
					maxUpdateTime: updateDebouncer.maxUpdateTime,
					isAborted: () => controller.signal.aborted,
					onAbort: () => controller.abort(),
					onStreamStart: () => {},
					eventNumber,
					onDrawn: (number) => (drawn = { messageId: reply.id, eventNumber: number }),
					discardBuffered: () => controller.signal.reason === "stop",
					onTitle: (title) => convsStore.update(runConvId, { title }),
					onTurnState: (update) => {
						noteServerNow(update.serverNow);
					},
					onError: (update) => {
						$error = update.message ?? ERROR_MESSAGES.default;
					},
				}
			);
		} catch (err) {
			console.error(err);
		} finally {
			const aborted = controller.signal.aborted;
			if (reattachController === controller) reattachController = undefined;
			if (!aborted && end === "refused") {
				// The stream could not be opened, with many tabs open say: the chat is read
				// again now and then instead, and each reading tries the stream once more.
				refused = reply;
				if (convId === runConvId) reloadLater(runConvId);
			} else if (!aborted) {
				refusals = 0;
				reattachGuard.ended(reply, Date.now());
				// Reconcile with the canonical message once the run ends. Skip on abort
				// (navigation/stop refresh themselves) or if we have moved conversations.
				if (convId === runConvId) {
					await Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
				}
			}
		}
	}

	function reloadLater(id: string) {
		clearTimeout(reattachRetryTimer);
		refusals += 1;
		reattachRetryTimer = setTimeout(
			async () => {
				if (!showing(id) || owner || reattachController) return;
				try {
					// A reload that fails sends the user home: see that the chat answers first. A
					// sign-in that ended or a chat that is gone does go home.
					await apiV3(`/conversations/${encodeURIComponent(id)}`);
				} catch (err) {
					const gone = err instanceof ApiV3Error && (err.status === 401 || err.status === 404);
					if (!gone) return reloadLater(id);
				}
				await Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
			},
			Math.min(30_000, 5_000 * 2 ** (refusals - 1))
		);
	}

	$effect(() => () => clearTimeout(reattachRetryTimer));

	// Poll the stopped reply's status until it is no longer being written, bounded at ~3.2s.
	// Used after a Stop so the post-stop refresh reads settled data instead of a mid-abort
	// snapshot.
	async function waitForTerminalPersist(id: string, messageId: string) {
		for (let attempt = 0; attempt < 8 && showing(id); attempt++) {
			try {
				const { items } = await apiV3<{ items: ApiMessage[] }>(
					`/conversations/${encodeURIComponent(id)}/messages?leaf=${encodeURIComponent(messageId)}&limit=1`
				);
				if (items[0]?.status !== "running") return;
			} catch {
				return; // cannot verify; fall through to the single refresh
			}
			await new Promise((resolve) => setTimeout(resolve, 400));
		}
	}

	async function stopGeneration() {
		const lastAssistant =
			(reattachController ? followed : undefined) ??
			(owner ? messages.findLast((m) => m.from === "assistant") : replyToFollow());
		// A reply this tab sent streams from the send itself, which numbers nothing and may not
		// be stored yet: the stop of the whole chat takes both.
		const generationId = owner?.generationId;
		const sentHere = owner !== undefined;
		// Snapshot the stop point first, so that the saved reply cannot "grow back" past what the
		// user saw while the stop was in flight: the characters on screen for a send, else the
		// number of the last event that was drawn.
		const stopPoint =
			generationId !== undefined && lastAssistant
				? { generationId, seenContentLength: lastAssistant.content.length }
				: undefined;
		const lastEvent =
			lastAssistant && drawn?.messageId === lastAssistant.id
				? drawn.eventNumber
				: (lastAssistant?.materializedSeq ?? (lastAssistant?.content ? undefined : 0));

		stopRequestedFor = convId;
		const stoppedConvId = convId;
		// A turn this tab sent is refreshed when its send returns (writeMessage's finally).
		const followedBySend = owner !== undefined;
		$isAborted = true;
		$loading = false;
		messageUpdatesAbortController.abort();
		reattachController?.abort("stop");
		reattachController = undefined;

		const wasInterrupted = lastAssistant?.interrupted;
		// Mark the last assistant message as interrupted locally so
		// isConversationGenerationActive() immediately returns false,
		// preventing $loading from re-enabling.
		if (lastAssistant) {
			lastAssistant.interrupted = true;
		}

		// The other replies of the chat that run or wait: Stop ends them all, as the stop of the
		// whole chat does for a send.
		const others = messages.filter((m) => {
			const state = turnStateOf(m)?.state;
			return (
				m.id !== lastAssistant?.id &&
				(state === "running" || state === "waiting" || state === "awaiting_input")
			);
		});

		const sendStopRequest = async () => {
			if (!sentHere && lastAssistant) {
				const stop = (messageId: string, body: { lastEvent?: number }) =>
					apiV3(
						`/conversations/${encodeURIComponent(stoppedConvId)}/messages/${encodeURIComponent(messageId)}/stop`,
						{ method: "POST", body }
					);
				await Promise.all([
					stop(lastAssistant.id, lastEvent === undefined ? {} : { lastEvent }),
					// One of the others that is gone has nothing left to stop.
					...others.map((reply) =>
						stop(reply.id, {}).catch((err) => {
							if (!(err instanceof ApiV3Error && err.status === 404)) throw err;
						})
					),
				]);
				return;
			}
			const response = await fetch(`${base}/conversation/${stoppedConvId}/stop-generating`, {
				method: "POST",
				...(stopPoint && {
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(stopPoint),
				}),
			});
			if (!response.ok) {
				throw new Error(`Stop request failed: ${response.status}`);
			}
		};

		// Store the request so writeMessage's finally block can await it
		// before refreshing data. Losing this request entirely means the server
		// never learns about the stop (the abort marker is what cross-pod
		// generation watchers act on), so retry with backoff instead of giving
		// up after a single transient failure.
		const done = (async () => {
			const delays = [0, 300, 1000, 3000];
			for (const [attempt, delay] of delays.entries()) {
				if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
				try {
					await sendStopRequest();
					return true;
				} catch (err) {
					if (attempt === delays.length - 1) {
						console.error("Failed to stop generation", err);
						$error = m["chat.page.stop_failed"]();
					}
				}
			}
			// The turn still runs: give Stop back. Left alone if a send or another
			// Stop has taken over since.
			if (stopRequestedFor === stoppedConvId) {
				stopRequestedFor = null;
				if (lastAssistant) lastAssistant.interrupted = wasInterrupted;
				if (showing(stoppedConvId)) $isAborted = false;
			}
			return false;
		})();
		pendingStop = { chat: stoppedConvId, generationId, messageId: lastAssistant?.id, done };

		if (followedBySend) {
			await done;
			return;
		}
		await refreshAfterStop(stoppedConvId, lastAssistant?.id, done);
	}

	// A re-attached turn (after a reload, from another device) has no send to refresh it,
	// and Stop has just closed its stream: what the stop changed, such as a card that was
	// waiting for an answer, only arrives by loading the conversation again.
	// Not async up to `postTurnSync`: a send made while the stop request is still in flight
	// must wait too, or this refresh lands on its stream.
	async function refreshAfterStop(
		id: string,
		messageId: string | undefined,
		stopRequest: Promise<boolean>
	) {
		const sync = (async () => {
			const stopped = await stopRequest;
			if (pendingStop?.done === stopRequest) pendingStop = undefined;
			if (!showing(id)) return;
			if (stopped && messageId) await waitForTerminalPersist(id, messageId);
			// A send that stopped waiting for us clears the stop: its stream is not to be replaced.
			if (!showing(id) || (stopped && stopRequestedFor !== id) || owner) return;
			await Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
			await tick();
			// The stop closed the stream of a turn that runs on.
			if (!stopped) void reattachToRun();
		})();
		// A send in between waits for it, as after any turn.
		postTurnSyncs.set(id, sync);
		try {
			await sync;
		} finally {
			if (postTurnSyncs.get(id) === sync) postTurnSyncs.delete(id);
		}
	}

	function handleKeydown(event: KeyboardEvent) {
		// Stop generation on ESC key when loading
		if (event.key === "Escape" && $loading) {
			event.preventDefault();
			stopGeneration();
		}
	}

	onMount(async () => {
		// Read the first message from SvelteKit shallow-routing history state.
		// Text is serialized directly; File objects travel via the pendingFiles
		// client-side Map, retrieved once by nonce and then discarded.
		// On a hard refresh page.state is empty, so both values are undefined
		// and we skip straight to the background-generation check below.
		const pendingText = page.state.pendingMessage as string | undefined;
		const pendingDictated = page.state.pendingDictated === true;
		const pendingNonce = page.state.pendingFilesNonce as string | undefined;
		// A first message may be files alone: the text is empty, the nonce is set.
		if (pendingText || pendingNonce) {
			const nonce = pendingNonce;
			files = nonce ? consumePendingFiles(nonce) : [];
			// Clear the history entry before submitting: returning to it via
			// Back/Forward re-runs onMount, and a lingering pendingMessage
			// would resubmit the prompt (without files, whose nonce is spent).
			goto("", { shallow: true, replace: true });

			await writeMessage({ prompt: pendingText ?? "", dictated: pendingDictated });
		}

		// Resume a generation still in flight for this conversation on load.
		reattachToRun();
	});

	async function onMessage(content: string, opts?: { dictated?: boolean }) {
		await writeMessage({ prompt: content, dictated: opts?.dictated === true });
	}

	async function onRetry(payload: {
		id: Message["id"];
		content?: string;
		continueFromPartial?: boolean;
	}) {
		if (requireAuthUser()) return;

		if (payload.continueFromPartial) {
			// Continue a failed turn: its partial output stays in the thread and in the
			// prompt, and a user turn asks the model to go on (never an assistant
			// prefill, which Anthropic models reject). A plain send under the failed message.
			messagesPath = createMessagesPath(messages, payload.id);
			await writeMessage({
				prompt: m["chat.turn_failed.continue_prompt"](),
				messageId: payload.id,
				automatic: true,
			});
			return;
		}

		const lastMsgId = payload.id;
		messagesPath = createMessagesPath(messages, lastMsgId);

		await writeMessage({
			prompt: payload.content,
			messageId: payload.id,
			isRetry: true,
		});
	}

	async function onShowAlternateMsg(payload: { id: Message["id"] }) {
		const msgId = payload.id;
		messagesPath = createMessagesPath(messages, msgId);
	}

	const settings = useSettingsStore();
	$effect(() => {
		if (toolApprovalForConv !== page.params.id) {
			toolApprovalForConv = page.params.id ?? null;
			autoApproveTools =
				(data.toolApprovalOverride ?? $settings.toolApprovalPolicy) === "always-allow";
		}
	});
	// Artifact versions the owner deleted: the registries flag them (C122).
	$effect(() => {
		prunedVersions.set(data.prunedArtifactVersions);
		return () => prunedVersions.set([]);
	});
	// The helpers the owner archived or deleted: the list and the cards read it.
	$effect(() => {
		subAgentMarks.set(data.archivedSubAgents, data.deletedSubAgents);
		return () => subAgentMarks.set();
	});
	let messages = $state(untrack(() => data.messages));
	// Local copy of rootMessageId avoids mutating the load-data prop directly.
	// It is set when the first message of a new conversation is created, and
	// re-synced from server data whenever the conversation changes.
	let rootMessageId = $state(untrack(() => data.rootMessageId));

	// Resync local message state from server data ONLY when the conversation
	// changes (sidebar navigation) or the load data itself was refreshed
	// (post-stream invalidation). Two hard constraints, both learned from
	// prod incidents:
	//
	// 1. `pending` must NOT be a reactive dependency of this effect. It flips
	//    false when the first streaming token arrives; reading it tracked made
	//    that flip re-run the effect and overwrite the locally appended
	//    user/assistant messages with the stale page-load snapshot, blanking
	//    the conversation until the stream finished (prod incident 2026-06-11).
	//    It is therefore only ever read inside untrack().
	// 2. A sync may only happen when `data.messages` identity actually changed
	//    (or the conversation changed): re-running this effect for any other
	//    reason must be a no-op.
	//
	// A mid-stream load refresh (pending still true) is intentionally skipped;
	// the finally block in writeMessage invalidates again after the stream
	// ends, so the post-completion sync still lands.
	let _lastSyncedConvId = untrack(() => convId); // plain variable — no reactive overhead needed
	let _lastSyncedMessages = untrack(() => data.messages); // plain variable — identity tracking only
	$effect(() => {
		const currentConvId = convId; // reactive dep
		const newMessages = data.messages; // reactive dep

		const convChanged = currentConvId !== _lastSyncedConvId;
		const dataChanged = newMessages !== _lastSyncedMessages;

		if (convChanged || (dataChanged && untrack(() => !pending))) {
			messages = newMessages;
			rootMessageId = data.rootMessageId;
			_lastSyncedConvId = currentConvId;
			_lastSyncedMessages = newMessages;
			// Drop the reattach for the previous conversation/snapshot and resume if the
			// current one is in flight. In untrack() so it adds no reactive dependencies.
			untrack(() => {
				reattachController?.abort();
				reattachController = undefined;
				clearTimeout(reattachRetryTimer);
				drawn = undefined;
				if (convChanged) {
					reattachGuard.reset();
					refusals = 0;
					answeredMessageId = undefined;
				}
				reattachToRun();
			});
		}
	});

	$effect(() => {
		// No staleness heuristic: the reaper marks a dead run terminal, flipping this false.
		const reply = messages.find((m) => m.id === followedId);
		const streaming =
			isConversationGenerationActive(messages) ||
			messages.some(isRunningReply) ||
			(reply !== undefined && !isAssistantGenerationTerminal(reply));
		if (stopRequestedFor === convId) {
			$loading = false;
		} else if (streaming) {
			$loading = true;
		} else if (!pending) {
			$loading = false;
		}
	});

	// A turn the server starts with nobody typing (a woken chat, a scheduled run) shows up live:
	// the watcher's feed reports it for this conversation, and an idle page reloads its messages
	// once per change, then the usual re-attach streams the reply. A turn this tab started is
	// left to its own stream.
	let lastServerTurnKey = "";
	$effect(() => {
		const running = activeGenerations.has(convId);
		const parked = activeGenerations.parkedStatus(convId);
		const latest = activeGenerations.latestMessageId(convId);
		const key = `${running}:${parked ?? ""}:${latest ?? ""}`;
		untrack(() => {
			const previous = lastServerTurnKey;
			lastServerTurnKey = key;
			if (key === previous || !browser) return;
			// Something of this conversation is live, or its latest turn is a message this page lacks.
			const unseen = latest !== undefined && !messages.some((m) => m.id === latest);
			if (!running && !parked && !unseen) return;
			if ($loading || pending || owner || reattachController) return;
			void Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
		});
	});

	// No discovery here, by design: the reattach subscription is keyed by the
	// TURN and stays open across parks and questions, so resumes and answers
	// arrive on the held connection. The turn state travels in-band; the only
	// thing this tab notes from it is the clock-skew reference.
	$effect(() => {
		noteServerNow(data.turnState?.serverNow);
	});

	// create a linear list of `messagesPath` from `messages` that is a tree of threaded messages
	let messagesPath = $derived(createMessagesPath(messages));

	// The sandbox is session-global, so the open conversation's attachments are
	// offered to it from here and taken back on leaving: never another
	// conversation's files.
	// Mounting itself waits for the first code run (attachmentMounts.svelte.ts).
	// Registered while the page is created (`trackAttachmentSource`), so a code card
	// already on screen finds the files when it starts its first run.
	// It reads `messagesPath` (the branch on screen, not the whole tree: another branch's files are not
	// here), so it comes after it.
	trackAttachmentSource(() =>
		convId
			? { conversationId: convId, messages: messagesPath, generationId: owner?.generationId }
			: null
	);
	let messagesAlternatives = $derived(createMessagesAlternatives(messages));

	$effect(() => {
		if (browser && messagesPath.at(-1)?.id) {
			localStorage.setItem("leafId", messagesPath.at(-1)?.id as string);
		}
	});

	beforeNavigate(({ shallow, type, to, complete }) => {
		if (shallow && type === "goto") return;
		const chat = page.params.id;
		if (!chat) return;

		const stays = to?.params?.id === chat && to.route.id === page.route.id;
		const here = [...sends].filter((send) => send.chat === chat && !send.left);
		const unposted = here.filter((send) => !send.posted);
		// The same chat again: a send that has not gone out yet goes on.
		if (stays && unposted.length) return;

		const typed = draft;
		const texts = unposted.map((send) => send.text);
		const held = owner && !owner.posted ? owner : undefined;
		// Decided here and not from `page.params`, which still names this chat while the next loads.
		for (const send of here) {
			send.left = !stays;
			keepText(send);
		}
		if (!stays && owner?.chat === chat) release(owner);

		// Stop consuming here; the generation keeps running server-side and this or
		// another tab reattaches to it on the next visit.
		$isAborted = true;
		$loading = false;
		if (!held) messageUpdatesAbortController.abort();
		reattachController?.abort();
		reattachController = undefined;

		// Another guard kept the user here: what was not posted yet carries on. Not when the
		// page unloads ("leave"): the browser's own prompt may still let the user go.
		complete?.catch((err: Error) => {
			if (type === "leave" || err.message !== "navigation cancelled" || !unposted.length) return;
			unposted.forEach((send, i) => Object.assign(send, { left: false, text: texts[i] }));
			draft = typed;
			writeComposerDraft(chatDraftKey(chat), typed);
			if (!held) return;
			owner = held;
			$isAborted = false;
			$loading = true;
			pending = true;
		});
	});

	let title = $derived.by(() => {
		const rawTitle =
			convsStore.list.find((conv) => conv.id === page.params.id)?.title ?? data.title;
		return rawTitle ? rawTitle.charAt(0).toUpperCase() + rawTitle.slice(1) : rawTitle;
	});
</script>

<svelte:window onkeydown={handleKeydown} />

<svelte:head>
	<title>{title}</title>
</svelte:head>

<ChatWindow
	loading={$loading}
	{pending}
	bind:sendFailedText
	bind:modelGoneMessage
	messages={messagesPath as Message[]}
	{messagesAlternatives}
	preprompt={data.preprompt}
	bind:files
	bind:draft
	bind:knowledgeBases
	bind:autoApproveTools
	conversationEffort={data.reasoningEffort}
	onmessage={onMessage}
	onretry={onRetry}
	onshowAlternateMsg={onShowAlternateMsg}
	onstop={stopGeneration}
	models={data.models}
	currentModel={findCurrentModel(data.models, data.oldModels, data.model)}
	chatModelId={data.model}
	conversationTitle={title}
	projectId={data.projectId}
	projectName={data.projectName}
/>
