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
		dropUnsentDraft,
		keepUnsentSendAsDraft,
		restoresSendText,
		writeComposerDraft,
	} from "#lib/utils/composerDraft.ts";
	import { UrlDependency } from "#lib/types/UrlDependency.ts";
	import { safeInvalidate } from "#lib/utils/safeInvalidate.ts";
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
	import { resolveStreamingMode, applyStreamingMode } from "#lib/utils/messageUpdates.ts";
	import {
		postMessage,
		sendRefusalSentence,
		sendRefused,
		storedFileRefs,
		uploadAttachments,
		type SendRequest,
	} from "#lib/utils/apiSend.ts";
	import { removeUploads, uploadsSent } from "#lib/utils/apiUpload.ts";
	import { answeredReply } from "#lib/stores/answeredReply.ts";
	import { consumeMessageUpdates } from "#lib/utils/consumeMessageUpdates.ts";
	import { MessageCodeExecutionUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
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
	import {
		WaitingMessages,
		waitingPoll,
		type Returned,
	} from "#lib/utils/waitingMessages.svelte.ts";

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
	/** The page was left for good: a wait that ends now must not send or poll. */
	let destroyed = false;
	onDestroy(() => (destroyed = true));
	/** What one `writeMessage` call owns. It belongs to its chat, whatever is on screen later. */
	type Send = {
		chat: string;
		/** The id this send gives its reply: what Stop names before the server has answered. */
		replyId: string;
		/** The text to keep as the chat's draft; null once it is in the thread or back in a box. */
		text: string | null;
		/** The text as it went into the draft, to take out again if the server has it after all. */
		kept?: string;
		/** It takes files from the composer, which empties when the chat changes. */
		hasFiles: boolean;
		/** Waiting for the last turn's refresh. */
		waiting: boolean;
		/** The message went out (its files are up before that). */
		posted: boolean;
		/** The user left the chat: nothing more is posted or shown for it. */
		left: boolean;
		/** Stop was pressed while it was on its way. */
		stopped: boolean;
		/** The server said no to the posted message: there is no reply to stop. */
		refused: boolean;
		/** `stored` is answered. */
		settled: boolean;
		/** Ends the uploads and the request. */
		request: AbortController;
		/** Whether the server has the message, once that is known. */
		stored: Promise<boolean>;
		settle: (stored: boolean) => void;
	};
	const sends = new Set<Send>();
	/** The send that owns the shared state (`$loading`, `pending`) until the server has answered. */
	let owner: Send | undefined;
	/** The composer's text, bound up from ChatWindow. */
	let draft = $state("");
	// The stream of the one reply being followed, this tab's send or another's. Aborted on
	// navigation, stop, a new send and conversation change.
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
	/** A send is taking files from the composer: they are not to be taken twice. */
	let sendingFiles = $state(false);
	/** Some of the box's text was spoken. */
	let dictatedDraft = $state(false);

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
	function keepText(send: Pick<Send, "chat" | "text" | "kept">) {
		if (!send.text) return;
		const here = !destroyed && page.params.id === send.chat;
		const kept = keepUnsentSendAsDraft(
			chatDraftKey(send.chat),
			send.text,
			here && draft ? draft : undefined
		);
		if (here) draft = kept;
		send.kept = send.text;
		send.text = null;
	}

	/** The server has a send whose text was kept when the user left: it is no longer unsent. */
	function dropKept(send: Pick<Send, "chat" | "kept">) {
		const sent = send.kept;
		if (!sent) return;
		send.kept = undefined;
		const key = chatDraftKey(send.chat);
		const here = !destroyed && page.params.id === send.chat;
		const rest = dropUnsentDraft(key, sent, here ? draft : undefined);
		if (here) draft = rest;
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
		resendUploads,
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
		/** Those already up. */
		resendUploads?: string[];
	}): Promise<void> {
		// A deleted chat takes nothing more.
		if (data.deleted) return;
		const sendConvId = convId;
		// This send's attachments: any added while it waits belong to the next message. A retry,
		// or an edit takes none: what is in the composer is for the next message.
		const sendFiles = isRetry ? [] : (resendFiles ?? [...(files ?? [])]);
		let settle: Send["settle"] = () => {};
		const stored = new Promise<boolean>((resolve) => (settle = resolve));
		const send: Send = {
			chat: sendConvId,
			replyId: v4(),
			text: prompt && !automatic && restoresSendText({ prompt, isRetry }) ? prompt : null,
			hasFiles: sendFiles.length > 0,
			waiting: false,
			posted: false,
			left: false,
			stopped: false,
			refused: false,
			settled: false,
			request: new AbortController(),
			stored,
			settle,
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
		if (send.hasFiles) sendingFiles = true;
		if (earlierSync) {
			send.waiting = true;
			await waitForPostTurnSync(earlierSync);
			send.waiting = false;
			if (gone()) {
				sends.delete(send);
				sendingFiles = false;
				return keepForLater();
			}
			// The refresh found the chat deleted: the text goes back in the box.
			if (data.deleted) {
				sends.delete(send);
				sendingFiles = false;
				return giveBack(send);
			}
		}
		explicitMessageId = serverIdFor(explicitMessageId, before);
		const messageId = explicitMessageId ?? messagesPath.at(-1)?.id ?? undefined;
		let resyncAndResend = false;
		/** The server has the message: its reply is followed, which refreshes at the end. */
		let accepted = false;
		/** The files that are up, for the message or a re-send of it. */
		let uploads = resendUploads;
		modelGoneMessage = null;
		// Retrying in place makes this chat the user's again.
		if (isRetry) keepChat(sendConvId);
		try {
			stopRequestedFor = null;
			$isAborted = false;
			$loading = true;
			pending = true;
			owner = send;
			// This tab may hold an open turn subscription (e.g. through an
			// awaiting-input park). The new reply is followed once the server has
			// it; nothing else may be drawing meanwhile.
			reattachController?.abort();
			reattachController = undefined;
			const base64Files = await Promise.all(
				sendFiles.map((file) =>
					// For the message on screen (its preview and download before the page
					// reloads). Audio carries none: it would be copied for nothing.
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
			if (send.stopped) return giveBack(send);

			// The ids this send gives the messages it creates; the server stores exactly these
			// (C156), so the thread needs no swap for the server's after the turn.
			const userMessageId = v4();
			const assistantMessageId = send.replyId;
			let messageToWriteToId: Message["id"] | undefined = undefined;
			// What the server is asked for: a new message, another version of one, or of a reply.
			let mode: SendRequest["mode"] = "send";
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
					mode = "edit";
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
				} else if (messageToRetry?.from === "assistant") {
					// we're retrying an assistant message, to generate a new answer
					// just add a sibling to the assistant answer where we can write to
					mode = "retry";
					messageToWriteToId = addSibling(
						{
							messages,
							rootMessageId,
						},
						{ from: "assistant", content: "", oneVersionPerTurn: true },
						messageId,
						assistantMessageId
					);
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
			}

			const messageToWriteTo = messages.find((message) => message.id === messageToWriteToId);
			if (!messageToWriteTo) {
				throw new Error(m["chat.page.write_target_missing"]());
			}

			try {
				const signal = send.request.signal;
				let again: SendRequest["files"];
				if (mode === "edit" && messageId) {
					// An edit names the files it keeps as the server knows them.
					const kept = messages.find((message) => message.id === messageId)?.files;
					if (kept?.length) again = await storedFileRefs(sendConvId, messageId, signal);
				} else if (mode === "send" && sendFiles.length) {
					uploads ??= await uploadAttachments(sendFiles, signal);
				}
				// Left or stopped while they went up: nothing is sent.
				if (gone() || send.stopped) signal.throwIfAborted();
				if (gone() || send.stopped) {
					if (uploads) removeUploads(uploads);
					return gone() ? keepForLater() : giveBack(send);
				}

				send.posted = true;
				if (uploads) uploadsSent(uploads);
				await postMessage(
					sendConvId,
					{
						mode,
						replyId: send.replyId,
						...(mode === "retry" ? {} : { messageId: userMessageId }),
						...(mode === "send"
							? { parentId: messageId, ...(dictated ? { dictated: true } : {}) }
							: { targetId: messageId }),
						...(mode === "retry" ? {} : { text: prompt || undefined }),
						...(uploads?.length ? { uploads } : {}),
						...(again?.length ? { files: again } : {}),
						...sendContext(),
					},
					{ signal, again: () => !send.stopped }
				);
			} catch (err) {
				send.refused = send.posted && sendRefused(err);
				const aborted =
					send.request.signal.aborted || (err instanceof DOMException && err.name === "AbortError");
				// A message the server does not hold: refresh below and send once more, quietly
				// (a second refusal is shown like any other). The uploads go with it.
				if (
					!aborted &&
					!send.stopped &&
					err instanceof ApiV3Error &&
					err.code === "message_not_found" &&
					!resentAfterSync
				) {
					resyncAndResend = true;
					return;
				}
				// Once posted, the server may be using them: only its refusal gives them back.
				if (uploads && (!send.posted || sendRefused(err))) removeUploads(uploads);
				// A user abort rejects the request; that is not an error worth a toast
				if (!aborted && !$isAborted && !send.left) {
					const text = sendRefusalSentence(err);
					error.set(text);
					if (err instanceof ApiV3Error && err.code === "model_gone") modelGoneMessage = text;
				}
				// The server never accepted this send: put a fresh send's text back. A Stop
				// that cancelled its files does too; retries already live in the thread.
				if (!send.left && send.text && (send.stopped || (!aborted && !$isAborted))) {
					giveBack(send);
				}
				return;
			}
			accepted = true;
			send.text = null;
			dropKept(send);

			// Clear only attachments this send actually consumed: a direct fix
			// request (artifact "ask to fix") empties `files` around its call and
			// restores the user's queued attachments right after, and an
			// unconditional clear here would wipe that restored queue.
			if (base64Files.length > 0 && !send.left) {
				files = files.filter((file) => !sendFiles.includes(file));
			}
			send.hasFiles = false;
			send.settled = true;
			send.settle(true);
			sendingFiles = false;
			// A Stop pressed on the way is being sent now; there is nothing to follow.
			if (send.stopped) return release(send);
			if (gone()) {
				release(send);
				// Back in the chat before the answer came: what it loaded may lack the message.
				if (!destroyed && page.params.id === sendConvId) {
					void safeInvalidate(UrlDependency.Conversation);
				}
				return;
			}
			// `pending` stays on until the reply's first words, or the end of the follow.
			if (owner === send) owner = undefined;
			void followReply(messageToWriteTo, { isRetry });
		} catch (err) {
			if ($isAborted || (err instanceof DOMException && err.name === "AbortError")) {
				// User-initiated abort, not an error
			} else if (err instanceof Error) {
				$error = err.message;
			} else {
				$error = ERROR_MESSAGES.default;
			}
			// A send that never went out puts its text back in the composer (ahead of
			// anything typed since).
			if (!send.left && send.text) giveBack(send);
			console.error(err);
		} finally {
			// The refresh below starts only after the stop bookkeeping, but the composer is
			// free from here: a send in between must wait for it too.
			let syncDone: () => void = () => {};
			const sync = new Promise<void>((resolve) => {
				syncDone = resolve;
			});
			// An accepted send is refreshed when its reply ends, a stopped one by the Stop.
			const refresh = !accepted && !send.stopped;
			if (refresh) postTurnSyncs.set(sendConvId, sync);
			// Aborted by leaving: what it had not handed over yet stays with its chat.
			if (send.left) holdBack(send);
			// The re-send below still has the text to keep if the user leaves meanwhile.
			else if (!resyncAndResend) send.text = null;
			if (owner === send) $loading = false;
			release(send);
			send.settled = true;
			send.settle(false);
			sendingFiles = false;
			try {
				// Only re-run the loads that actually need fresh data: the
				// conversation page (new messages) and the sidebar list
				// (updated title / updatedAt via client-owned store refresh).
				// Avoids the 5 redundant bootstrap requests (models, settings, user,
				// public-config, feature-flags) that a full invalidateAll() would trigger.
				// When this finally runs because beforeNavigate aborted the request
				// ($isAborted set without a stop click), invalidating would cancel
				// that very navigation (e.g. the "New Chat" click that triggered
				// the abort) before the router even exposes it via `navigating`.
				// Skip the refresh: the destination page loads its own data.
				const abortedByNavigation = $isAborted && stopRequestedFor !== sendConvId;
				if (refresh && !abortedByNavigation && !gone()) {
					await Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
					// Let the effect that copies the load data into `messages` run.
					await tick();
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
				if (uploads) removeUploads(uploads);
				keepForLater();
			} else if (resyncAndResend && data.deleted) {
				// The refresh found the chat deleted: nothing is re-sent, the text goes back.
				if (uploads) removeUploads(uploads);
				if (send.text) giveBack(send);
			} else if (resyncAndResend) {
				await writeMessage({
					prompt,
					messageId: explicitMessageId,
					isRetry,
					resentAfterSync: true,
					staleAt: before,
					automatic,
					resendFiles: sendFiles,
					resendUploads: uploads,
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

	// Follow a reply the server is writing into its message via the shared consumer: this
	// tab's send, or a turn it did not start (a returning tab, a second device, a run still
	// in flight at load). Resumes at the message's materialized cursor so no content is
	// replayed twice. The subscription is keyed by the TURN, not the producer: a parked wait
	// keeps the same connection, and the sweeper's resumed run continues the same sequence —
	// there is no new identity to discover.
	async function reattachToRun() {
		if (!browser || owner || reattachController || data.deleted) return;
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

		await followReply(reply);
	}

	/** Whether the reply has code out to be run that has no result yet. */
	function awaitsCode(reply: Message): boolean {
		const open = new Set<string>();
		for (const update of reply.updates ?? []) {
			if (update.type !== MessageUpdateType.CodeExecution) continue;
			if (update.subtype === MessageCodeExecutionUpdateType.Request) open.add(update.executionId);
			if (update.subtype === MessageCodeExecutionUpdateType.Resolved) {
				open.delete(update.executionId);
			}
		}
		return open.size > 0;
	}

	/** `sent`: the reply answers a send this tab just made. */
	async function followReply(reply: Message, sent?: { isRetry: boolean }) {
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
					onStreamStart: () => {
						if (!sent) return;
						if (pending) streamStart();
						pending = false;
					},
					eventNumber,
					onDrawn: (number) => (drawn = { messageId: reply.id, eventNumber: number }),
					discardBuffered: () => controller.signal.reason === "stop",
					onTitle: (title) => convsStore.update(runConvId, { title }),
					onTurnState: (update) => {
						noteServerNow(update.serverNow);
						// Parked before its first words: nothing is being written to wait for. Code
						// the page is running is still the turn at work, so Stop stays.
						if (
							sent &&
							!owner &&
							(update.state === "waiting" ||
								(update.state === "awaiting_input" && !awaitsCode(reply)))
						) {
							pending = false;
						}
					},
					onError: (update) => {
						// Of an older turn, followed again: shown, and no sign-in is started for it.
						if (!sent) {
							$error = update.message ?? ERROR_MESSAGES.default;
							return;
						}
						if (
							update.statusCode === 401 &&
							typeof update.message === "string" &&
							/oauth authorization|has been revoked|requested scopes/i.test(update.message)
						) {
							// The stored OAuth token was revoked or no longer matches scopes.
							// Restart the OAuth flow and return to this conversation afterwards.
							const next = encodeURIComponent(`${base}/conversation/${runConvId}`);
							window.location.assign(`${base}/login?next=${next}`);
						}
						// Anything else is shown on the message itself (ChatMessage reads
						// the same status update): a toast would cover the composer.
					},
				}
			);
		} catch (err) {
			console.error(err);
		} finally {
			const aborted = controller.signal.aborted;
			const mine = reattachController === controller;
			if (mine) reattachController = undefined;
			if (sent) {
				// A newer send or follow owns `pending` by now.
				if (!owner && (mine || !reattachController)) pending = false;
				// A first send that died before any text arrived leaves an empty
				// chat; the home page removes it when the next one is created.
				if (
					!sent.isRetry &&
					convId === runConvId &&
					messages.length <= 2 &&
					!reply.content &&
					streamErrorOf(reply)
				) {
					markAbandonedFirstChat(runConvId);
				}
			}
			if (!aborted && end === "refused") {
				// The stream could not be opened, with many tabs open say: the chat is read
				// again now and then instead, and each reading tries the stream once more.
				refused = reply;
				if (convId === runConvId) reloadLater(runConvId);
			} else if (!aborted) {
				void waiting.refresh(runConvId);
				refusals = 0;
				reattachGuard.ended(reply, Date.now());
				// Reconcile with the canonical message once the run ends. Skip on abort
				// (navigation/stop refresh themselves) or if we have moved conversations.
				if (convId === runConvId) {
					// A send in between waits: the refresh would drop its messages.
					const sync = Promise.all([
						safeInvalidate(UrlDependency.Conversation),
						convsStore.refresh(),
					]).then(() => tick());
					postTurnSyncs.set(runConvId, sync);
					try {
						await sync;
					} finally {
						if (postTurnSyncs.get(runConvId) === sync) postTurnSyncs.delete(runConvId);
					}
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
					// A 404 without the API's code, as a proxy's, says nothing about the chat.
					const gone =
						err instanceof ApiV3Error &&
						(err.status === 401 || (err.status === 404 && err.code === "not_found"));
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
		// A send still on its way has no reply on the server yet: it is named by the id it
		// proposed, and stopped as soon as the server has it.
		const sending = owner;
		const lastAssistant = sending
			? messages.find((m) => m.id === sending.replyId)
			: ((reattachController ? followed : undefined) ?? replyToFollow());
		if (sending) {
			sending.stopped = true;
			// Files still going up are cancelled; a message already posted is left to arrive.
			if (!sending.posted) sending.request.abort();
		}
		// Snapshot the stop point first, so that the saved reply cannot "grow back" past what the
		// user saw while the stop was in flight: the number of the last event that was drawn.
		const lastEvent = sending
			? 0
			: lastAssistant && drawn?.messageId === lastAssistant.id
				? drawn.eventNumber
				: (lastAssistant?.materializedSeq ?? (lastAssistant?.content ? undefined : 0));

		waiting.stopping(convId);
		stopRequestedFor = convId;
		const stoppedConvId = convId;
		$isAborted = true;
		$loading = false;
		reattachController?.abort("stop");
		reattachController = undefined;
		if (!owner) pending = false;

		const wasInterrupted = lastAssistant?.interrupted;
		// Mark the last assistant message as interrupted locally so
		// isConversationGenerationActive() immediately returns false,
		// preventing $loading from re-enabling.
		if (lastAssistant) {
			lastAssistant.interrupted = true;
		}

		// The other replies of the chat that run or wait: Stop ends them all.
		const others = messages.filter((m) => {
			const state = turnStateOf(m)?.state;
			return (
				m.id !== lastAssistant?.id &&
				(state === "running" || state === "waiting" || state === "awaiting_input")
			);
		});

		const sendStopRequest = async () => {
			const stop = (messageId: string, body: { lastEvent?: number }) =>
				apiV3(
					`/conversations/${encodeURIComponent(stoppedConvId)}/messages/${encodeURIComponent(messageId)}/stop`,
					{ method: "POST", body }
				);
			// A reply that is gone has nothing left to stop.
			const gone = (err: unknown) => {
				if (!(err instanceof ApiV3Error && err.status === 404)) throw err;
			};
			const stopOther = (id: string) => stop(id, {}).catch(gone);
			const named = async () => {
				const id = sending?.replyId ?? lastAssistant?.id;
				if (!id) return;
				const body = lastEvent === undefined ? {} : { lastEvent };
				if (!sending || (await sending.stored)) return void (await stop(id, body));
				// Posted and not refused: the server may have it, or yet get it, and run it.
				if (!sending.posted || sending.refused) return;
				await stop(id, body).catch(gone);
			};
			await Promise.all([named(), ...others.map((reply) => stopOther(reply.id))]);
		};

		// A reload or a closed tab ends the wait for a posted send's answer, and with it the Stop
		// below: it is sent as the page goes, and outlives it.
		const onPageHide = () => {
			if (!sending?.posted) return;
			for (const id of [sending.replyId, ...others.map((reply) => reply.id)]) {
				void apiV3(
					`/conversations/${encodeURIComponent(stoppedConvId)}/messages/${encodeURIComponent(id)}/stop`,
					{ method: "POST", body: id === sending.replyId ? { lastEvent: 0 } : {}, keepalive: true }
				).catch(() => {});
			}
		};
		if (sending) window.addEventListener("pagehide", onPageHide);

		// Losing this request entirely means the server never learns about the stop, so
		// retry with backoff instead of giving up after a single transient failure.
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
		void done.finally(() => window.removeEventListener("pagehide", onPageHide));

		await refreshAfterStop(stoppedConvId, sending?.replyId ?? lastAssistant?.id, done);
		// The stop held what waited: it comes back to the box.
		void waiting.refresh(stoppedConvId);
		return done;
	}

	const waiting = new WaitingMessages({
		showing,
		messages: () => messages,
		giveBack: returnToBox,
		keep: (chat, text) => keepText({ chat, text }),
		unkeep: (chat, text) => dropKept({ chat, kept: text }),
		reload: async (chat) => {
			// A send's messages are not yet the server's: loading now would drop them.
			if (owner || pending) return false;
			const sync = Promise.all([
				safeInvalidate(UrlDependency.Conversation),
				convsStore.refresh(),
			]).then(() => tick());
			postTurnSyncs.set(chat, sync);
			try {
				await sync;
			} catch (err) {
				console.error(err);
				return false;
			} finally {
				if (postTurnSyncs.get(chat) === sync) postTurnSyncs.delete(chat);
			}
			return showing(chat);
		},
		failed: (sentence) => ($error = sentence),
	});

	/** Puts what did not go back in the box, ahead of anything typed since. */
	function returnToBox(chat: string, returned: Returned) {
		const here = showing(chat);
		if (returned.replaces) dropKept({ chat, kept: returned.replaces });
		if (returned.text) {
			const kept = keepUnsentSendAsDraft(
				chatDraftKey(chat),
				returned.text,
				here && draft ? draft : undefined
			);
			if (here) {
				draft = kept;
				if (returned.dictated) dictatedDraft = true;
			}
		}
		if (here && returned.files.length) files = [...returned.files, ...files];
		if (returned.lostFiles || (!here && returned.files.length)) {
			$error = m["chat.page.attachments_not_kept"]();
		}
	}

	/** Where and when a message was written, as every send says it. */
	function sendContext() {
		// Only while the person chose "From this device"; never otherwise.
		const location = $settings.locationMode === "device" ? currentDeviceLocation() : undefined;
		return {
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			...(location ? { location } : {}),
			// The page runs Python itself.
			abilities: ["python" as const],
		};
	}

	/** A message sent while the reply runs: it waits on the server for the reply to end. */
	function queueMessage(content: string, opts?: { dictated?: boolean }) {
		const chat = convId;
		const sending = owner?.chat === chat ? owner : undefined;
		// The reply being followed can be on another branch than the one on screen.
		const onScreen = messagesPath.some((m) => m.id === followedId);
		const waitsFor =
			sending?.replyId ??
			(reattachController && onScreen ? followedId : undefined) ??
			(
				messagesPath.findLast(isRunningReply) ??
				messagesPath.findLast((m) => m.from === "assistant")
			)?.id;
		if (!waitsFor) {
			draft = content;
			if (opts?.dictated) dictatedDraft = true;
			return;
		}
		// Over already, stopped or failed, while another branch runs: nothing will end it.
		const reply = sending ? undefined : messages.find((m) => m.id === waitsFor);
		if (
			reply &&
			(reply.interrupted || turnStateOf(reply)?.state === "failed" || streamErrorOf(reply))
		) {
			void writeMessage({ prompt: content, dictated: opts?.dictated === true });
			return;
		}
		const taken = [...files];
		files = [];
		void waiting.add(
			chat,
			{
				text: content,
				files: taken,
				dictated: opts?.dictated === true,
				waitsFor,
				...sendContext(),
			},
			sending ? sending.stored : Promise.resolve(true)
		);
	}

	/** "Stop and send": ends the reply, then sends this at once. */
	async function stopAndSend(content: string, opts?: { dictated?: boolean }) {
		const chat = convId;
		const taken = [...files];
		const dictated = opts?.dictated === true;
		// Out of the box while the stop is on its way, so that nothing else sends them.
		files = [];
		const shown = waiting.placeholder(chat, content, taken.length);
		const stopped = await stopGeneration();
		shown();
		if (!showing(chat)) {
			const lostFiles = taken.length > 0;
			return returnToBox(chat, { text: content, files: [], dictated, lostFiles });
		}
		// A send takes its files from the box, and leaves them there if it is not taken.
		files = [...taken, ...files];
		if (!stopped) {
			return returnToBox(chat, { text: content, files: [], dictated, lostFiles: false });
		}
		await writeMessage({ prompt: content, dictated, resendFiles: taken });
	}

	// Stop has just closed the reply's stream: what the stop changed, such as a card that was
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
		// An Escape that closed a menu or a dialog must not also stop the reply
		if (event.defaultPrevented) return;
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
		// The reply has just ended and what waited for it has not gone yet: this goes behind it.
		// Not under a reply that waits for an approval or a question: that send goes as ever.
		const reply = messagesPath.findLast((m) => m.from === "assistant");
		const state = reply && turnStateOf(reply)?.state;
		const parked = state === "waiting" || state === "awaiting_input";
		if (!parked && waiting.expects(convId)) return queueMessage(content, opts);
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

	// Deleted elsewhere while open: nothing more comes for a reply that was running. The page
	// and the text in it stay. Every later load stops replies again; the notice is said once.
	let toldDeleted = "";
	$effect(() => {
		if (!data.deleted) return;
		const id = convId;
		untrack(() => {
			reattachController?.abort();
			reattachController = undefined;
			clearTimeout(reattachRetryTimer);
			waiting.abandon(id);
			for (const reply of messages) {
				if (!isAssistantGenerationTerminal(reply)) reply.interrupted = true;
			}
			pending = false;
			$loading = false;
			if (toldDeleted === id) return;
			toldDeleted = id;
			$error = m["chat.page.deleted_elsewhere"]();
		});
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

	// The messages waiting in the chat: read when it opens, when the feed says they or its turns
	// changed, and now and then while some wait.
	$effect(() => {
		const chat = convId;
		activeGenerations.waitingSignature(chat);
		activeGenerations.has(chat);
		activeGenerations.latestMessageId(chat);
		if (browser) untrack(() => void waiting.refresh(chat));
	});
	let someWait = $derived(waiting.has(convId));
	$effect(() => {
		if (!someWait) return;
		const chat = convId;
		const timer = setInterval(() => void waiting.refresh(chat), waitingPoll.ms);
		return () => clearInterval(timer);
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
	trackAttachmentSource(() => (convId ? { conversationId: convId, messages: messagesPath } : null));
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
		// The same chat again: a send on its way goes on.
		if (stays && (unposted.length || owner?.chat === chat)) return;

		// What is uploading for another page is dropped once the user is really gone.
		void complete?.then(
			() => {
				for (const send of here) if (send.left && !send.posted) send.request.abort();
			},
			() => {}
		);

		if (!stays) waiting.keepUnsent(chat);
		const typed = draft;
		const texts = here.map((send) => send.text);
		const held = owner?.chat === chat ? owner : undefined;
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
		reattachController?.abort();
		reattachController = undefined;
		if (!owner) pending = false;

		// Another guard kept the user here: a send still on its way carries on. Not when the
		// page unloads ("leave"): the browser's own prompt may still let the user go.
		complete?.catch((err: Error) => {
			if (type === "leave" || err.message !== "navigation cancelled") return;
			const open = here.filter((send) => !send.settled);
			if (!open.length) return;
			for (const send of open) {
				Object.assign(send, { left: false, text: texts[here.indexOf(send)], kept: undefined });
			}
			draft = typed;
			writeComposerDraft(chatDraftKey(chat), typed);
			if (!held || held.settled) return;
			owner = held;
			$isAborted = held.stopped;
			$loading = !held.stopped;
			pending = true;
		});
	});

	let title = $derived.by(() => {
		const rawTitle =
			convsStore.list.find((conv) => conv.id === page.params.id)?.title ??
			convsStore.titles[page.params.id ?? ""] ??
			data.title;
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
	deleted={data.deleted}
	conversationEffort={data.reasoningEffort}
	onmessage={onMessage}
	onretry={onRetry}
	onshowAlternateMsg={onShowAlternateMsg}
	onstop={stopGeneration}
	waiting={waiting.items(convId)}
	onqueue={queueMessage}
	onstopandsend={stopAndSend}
	onwaitingedit={(id) => void waiting.edit(convId, id)}
	onwaitingcancel={(id) => void waiting.cancel(convId, id)}
	queueBlocked={sendingFiles}
	bind:dictated={dictatedDraft}
	models={data.models}
	currentModel={findCurrentModel(data.models, data.oldModels, data.model)}
	chatModelId={data.model}
	conversationTitle={title}
	projectId={data.projectId}
	projectName={data.projectName}
/>
