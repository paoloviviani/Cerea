import { m } from "#lib/paraglide/messages.js";
import type { MessageFile } from "#lib/types/Message.ts";
import {
	type MessageUpdate,
	type MessageToolUpdate,
	type MessageToolCallUpdate,
	type MessageToolResultUpdate,
	type MessageToolErrorUpdate,
	type MessageToolProgressUpdate,
	type MessageElicitationUpdate,
	type MessageElicitationRequestUpdate,
	type MessageElicitationResolvedUpdate,
	type MessageCodeExecutionUpdate,
	type MessageCodeExecutionRequestUpdate,
	type MessageCodeExecutionResolvedUpdate,
	type MessageCodeExecutionOutputsUpdate,
	type MessagePlanUpdate,
	type MessageSubAgentUpdate,
	type MessageBrowseUpdate,
	type MessageCompactionUpdate,
	type MessageMemoryUpdate,
	type MessageBackgroundTaskUpdate,
	type MessageAgentSessionUpdate,
	MessageUpdateType,
	MessageUpdateStatus,
	MessageToolUpdateType,
	MessageElicitationUpdateType,
	MessageCodeExecutionUpdateType,
} from "#lib/types/MessageUpdate.ts";
import type { StreamingMode } from "#lib/types/Settings.ts";

/** A send the server refused before any reply stream opened; carries the HTTP status. */
export class SendRefusedError extends Error {
	constructor(
		message: string,
		readonly status: number
	) {
		super(message);
		this.name = "SendRefusedError";
	}
}

type MessageUpdateRequestOptions = {
	base: string;
	inputs?: string;
	messageId?: string;
	isRetry: boolean;
	/** Some of `inputs` was spoken: the message is marked and the model is told. */
	dictated?: boolean;
	isContinue?: boolean;
	/** Ids this tab minted for the messages the send creates; the server stores exactly them. */
	userMessageId?: string;
	assistantMessageId?: string;
	/** Continue the tool call a durable elicitation parked, before generating. */
	resumeElicitationId?: string;
	// Client-chosen id for this generation run, echoed back by stop-generating
	// so the server can match a stop point to the run it belongs to
	generationId?: string;
	files?: MessageFile[];
	// User's IANA timezone (e.g. "America/New_York")
	timezone?: string;
	// Rounded device coordinates; the server uses them only if the setting is "device"
	location?: { lat: number; lon: number; accuracy?: number };
	streamingMode?: StreamingMode;
};

type ChunkDetector = (buffer: string) => string | null;

type SmoothStreamConfig = {
	minDelayMs?: number;
	maxDelayMs?: number;
	minRateCharsPerMs?: number;
	maxBufferedMs?: number;
	_internal?: {
		now?: () => number;
		sleep?: (ms: number) => Promise<void>;
		detectChunk?: ChunkDetector;
	};
};

export async function fetchMessageUpdates(
	conversationId: string,
	opts: MessageUpdateRequestOptions,
	abortSignal: AbortSignal
): Promise<AsyncGenerator<MessageUpdate>> {
	const abortController = new AbortController();
	abortSignal.addEventListener("abort", () => abortController.abort());

	const form = new FormData();

	const optsJSON = JSON.stringify({
		inputs: opts.inputs || undefined,
		id: opts.messageId,
		is_retry: opts.isRetry,
		...(opts.dictated ? { dictated: true } : {}),
		...(opts.userMessageId ? { userMessageId: opts.userMessageId } : {}),
		...(opts.assistantMessageId ? { assistantMessageId: opts.assistantMessageId } : {}),
		...(opts.resumeElicitationId ? { resumeElicitationId: opts.resumeElicitationId } : {}),
		is_continue: Boolean(opts.isContinue),
		generationId: opts.generationId,
		timezone: opts.timezone,
		...(opts.location ? { location: opts.location } : {}),
	});

	opts.files?.forEach((file) => {
		if (file.binary) {
			form.append("files", new File([file.binary], "binary;" + file.name, { type: file.mime }));
			return;
		}
		const name = file.type + ";" + file.name;

		form.append("files", new File([file.value], name, { type: file.mime }));
	});

	form.append("data", optsJSON);

	const response = await fetch(`${opts.base}/conversation/${conversationId}`, {
		method: "POST",
		body: form,
		signal: abortController.signal,
	});

	if (!response.ok) {
		const errorMessage = await response
			.json()
			.then((obj) => obj.message)
			.catch(() =>
				m["chat.errors.status_code"]({ status: response.status, text: response.statusText })
			);
		throw new SendRefusedError(errorMessage, response.status);
	}
	if (!response.body) {
		throw Error(m["chat.errors.no_body"]());
	}

	return applyStreamingMode(
		endpointStreamToIterator(response, abortController),
		opts.streamingMode ?? "smooth"
	);
}

export function applyStreamingMode(
	iterator: AsyncGenerator<MessageUpdate>,
	streamingMode: StreamingMode
): AsyncGenerator<MessageUpdate> {
	if (streamingMode === "smooth") {
		return smoothStreamUpdates(iterator);
	}

	// "raw" keeps source stream intact.
	return iterator;
}

export function resolveStreamingMode(s: { streamingMode?: unknown }): StreamingMode {
	return s.streamingMode === "raw" || s.streamingMode === "smooth" ? s.streamingMode : "smooth";
}

async function* endpointStreamToIterator(
	response: Response,
	abortController: AbortController
): AsyncGenerator<MessageUpdate> {
	const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
	if (!reader) throw Error(m["chat.errors.endpoint_no_body"]());

	// Handle any cases where we must abort
	reader.closed.then(() => abortController.abort());

	// Handle logic for aborting
	abortController.signal.addEventListener("abort", () => reader.cancel());

	// ex) If the last response is => {"type": "stream", "token":
	// It should be => {"type": "stream", "token": "Hello"} = prev_input_chunk + "Hello"}
	let prevChunk = "";
	while (!abortController.signal.aborted) {
		const { done, value } = await reader.read();
		if (done) {
			abortController.abort();
			break;
		}
		if (!value) continue;

		const { messageUpdates, remainingText } = parseMessageUpdates(prevChunk + value);
		prevChunk = remainingText;
		for (const messageUpdate of messageUpdates) yield messageUpdate;
	}
}

function parseMessageUpdates(value: string): {
	messageUpdates: MessageUpdate[];
	remainingText: string;
} {
	const inputs = value.split("\n");
	const messageUpdates: MessageUpdate[] = [];
	for (const input of inputs) {
		try {
			messageUpdates.push(JSON.parse(input) as MessageUpdate);
		} catch (error) {
			// in case of parsing error, we return what we were able to parse
			if (error instanceof SyntaxError) {
				return {
					messageUpdates,
					remainingText: inputs.at(-1) ?? "",
				};
			}
		}
	}
	return { messageUpdates, remainingText: "" };
}

/** Time constant for the arrival-rate estimate: reacts within ~1s to pace changes. */
const ARRIVAL_RATE_TAU_MS = 1000;
/** Pace slightly above the estimated arrival rate so the queue trends empty. */
const ARRIVAL_RATE_HEADROOM = 1.1;
/** Boundary-less runs (hashes, base64, CJK without Intl.Segmenter) flush at this size. */
const MAX_PENDING_CHARS = 64;

export async function* smoothStreamUpdates(
	iterator: AsyncGenerator<MessageUpdate>,
	{
		minDelayMs = 5,
		maxDelayMs = 80,
		minRateCharsPerMs = 0.3,
		maxBufferedMs = 400,
		_internal: { now = () => performance.now(), sleep = defaultSleep, detectChunk } = {},
	}: SmoothStreamConfig = {}
): AsyncGenerator<MessageUpdate> {
	const chunkDetector = detectChunk ?? createWordChunkDetector();
	const queue: Array<{ update: MessageUpdate; arrivedAt: number }> = [];
	let queuedStreamChars = 0;
	let producerDone = false;
	let producerError: unknown = null;
	let pendingBuffer = "";
	/** Where each source token ends in the pending text, with the number it came with. */
	let pendingNumbers: Array<{ end: number; eventNumber?: number }> = [];

	let wakeConsumer: (() => void) | null = null;
	const wake = () => {
		wakeConsumer?.();
		wakeConsumer = null;
	};
	const nextWake = () =>
		new Promise<void>((resolve) => {
			wakeConsumer = resolve;
		});

	// Exponentially-decayed estimate of the source arrival rate (chars/ms).
	// Pacing the output at the rate text actually arrives keeps the cadence
	// steady through network burstiness instead of draining fast and freezing.
	let arrivalAcc = 0;
	let arrivalAt: number | null = null;
	const observeArrival = (chars: number) => {
		const t = now();
		if (arrivalAt !== null) arrivalAcc *= Math.exp((arrivalAt - t) / ARRIVAL_RATE_TAU_MS);
		arrivalAcc += chars;
		arrivalAt = t;
	};
	const arrivalRate = () =>
		arrivalAt === null
			? 0
			: (arrivalAcc * Math.exp((arrivalAt - now()) / ARRIVAL_RATE_TAU_MS)) / ARRIVAL_RATE_TAU_MS;

	const enqueue = (update: MessageUpdate) => {
		if (update.type === MessageUpdateType.Stream) {
			queuedStreamChars += update.token.length;
		}
		queue.push({ update, arrivedAt: now() });
		wake();
	};

	/** Passes on the first `length` pending characters, numbered as the last of them is. */
	const enqueuePending = (length: number) => {
		const last = pendingNumbers.find((source) => source.end >= length);
		const eventNumber = last?.eventNumber;
		enqueue({
			type: MessageUpdateType.Stream,
			token: pendingBuffer.slice(0, length),
			...(eventNumber === undefined ? {} : { eventNumber }),
		});
		pendingBuffer = pendingBuffer.slice(length);
		pendingNumbers = pendingNumbers.flatMap((source) =>
			source.end > length ? [{ ...source, end: source.end - length }] : []
		);
	};

	const flushPendingBuffer = () => {
		if (pendingBuffer.length > 0) enqueuePending(pendingBuffer.length);
	};

	// Updates rendered outside the message text flow (liveness pings, the
	// conversation title, the routed-model badge). They pass through without
	// flushing a partially-buffered word; anything else flushes first so text
	// never appears cut short next to tool/status/final updates.
	const isOutOfBand = (update: MessageUpdate): boolean =>
		update.type === MessageUpdateType.Title ||
		update.type === MessageUpdateType.RouterMetadata ||
		update.type === MessageUpdateType.TurnStats ||
		(update.type === MessageUpdateType.Status && update.status === MessageUpdateStatus.KeepAlive);

	const producer = (async () => {
		for await (const messageUpdate of iterator) {
			// A replacement is applied whole and where it is, like any update that is not text.
			if (
				messageUpdate.type !== MessageUpdateType.Stream ||
				messageUpdate.replaceFrom !== undefined
			) {
				if (!isOutOfBand(messageUpdate)) flushPendingBuffer();
				enqueue(messageUpdate);
				continue;
			}

			if (!messageUpdate.token) continue;

			observeArrival(messageUpdate.token.length);
			pendingBuffer += messageUpdate.token;
			pendingNumbers.push({
				end: pendingBuffer.length,
				eventNumber: messageUpdate.eventNumber,
			});
			let chunk: string | null;
			while ((chunk = chunkDetector(pendingBuffer)) !== null && chunk.length > 0) {
				enqueuePending(chunk.length);
			}
			if (pendingBuffer.length >= MAX_PENDING_CHARS) flushPendingBuffer();
		}
		flushPendingBuffer();
	})()
		.catch((error) => {
			producerError = error;
		})
		.finally(() => {
			producerDone = true;
			wake();
		});

	// Pacing: after emitting a chunk, reserve `chunkLen / targetRate` ms before
	// the next chunk may appear. A source slower than the target is never
	// delayed (its own gaps exceed the reservation, so the first word and every
	// word of a slow stream render the moment they arrive); a faster source is
	// spread out evenly. No chunk is ever held more than maxBufferedMs past its
	// arrival, and the catch-up rate drains a backlog linearly by that deadline
	// rather than dumping it all at once.
	let nextEmitAt = 0;
	try {
		for (;;) {
			const entry = queue.shift();
			if (!entry) {
				if (producerDone) break;
				await nextWake();
				continue;
			}

			const { update } = entry;
			if (update.type !== MessageUpdateType.Stream) {
				yield update;
				continue;
			}

			const deadline = maxBufferedMs > 0 ? entry.arrivedAt + maxBufferedMs : Infinity;
			const waitMs = Math.round(Math.min(nextEmitAt, deadline) - now());
			if (waitMs > 0) await sleep(waitMs);

			queuedStreamChars -= update.token.length;
			yield update;

			const catchUpRate = maxBufferedMs > 0 ? queuedStreamChars / Math.max(1, deadline - now()) : 0;
			const targetRate = Math.max(
				arrivalRate() * ARRIVAL_RATE_HEADROOM,
				minRateCharsPerMs,
				catchUpRate
			);
			const effectiveMinDelayMs = catchUpRate > minRateCharsPerMs ? 0 : minDelayMs;
			const spacingMs = Math.max(
				effectiveMinDelayMs,
				Math.min(maxDelayMs, update.token.length / targetRate)
			);
			nextEmitAt = now() + spacingMs;
		}

		await producer;
		if (producerError) throw producerError;
	} finally {
		// Stop pulling from the source if our consumer stops early.
		void iterator.return(undefined);
	}
}

function createWordChunkDetector(): ChunkDetector {
	if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
		const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
		return (buffer: string): string | null => {
			if (buffer.length === 0) return null;
			let sawWord = false;

			for (const part of segmenter.segment(buffer)) {
				if (!sawWord) {
					sawWord = Boolean(part.isWordLike);
					continue;
				}
				// A new word begins right after the previous one: split before it.
				// This is what gives word-level cadence to CJK text, which has no
				// whitespace between words.
				if (part.isWordLike) return buffer.slice(0, part.index);
				// Whitespace is always a safe split point: split after it.
				if (/\s/.test(part.segment)) return buffer.slice(0, part.index + part.segment.length);
				// Trailing punctuation stays attached to the word before it.
			}

			return null;
		};
	}

	const wordWithTrailingBoundary = /\S+\s+/m;
	return (buffer: string): string | null => {
		const match = wordWithTrailingBoundary.exec(buffer);
		if (!match) return null;
		return buffer.slice(0, match.index) + match[0];
	};
}

// Tool update type guards for UI rendering
export const isMessageToolUpdate = (update: MessageUpdate): update is MessageToolUpdate =>
	update.type === MessageUpdateType.Tool;

export const isMessageToolCallUpdate = (update: MessageUpdate): update is MessageToolCallUpdate =>
	isMessageToolUpdate(update) && update.subtype === MessageToolUpdateType.Call;

export const isMessageToolResultUpdate = (
	update: MessageUpdate
): update is MessageToolResultUpdate =>
	isMessageToolUpdate(update) && update.subtype === MessageToolUpdateType.Result;

export const isMessageToolErrorUpdate = (update: MessageUpdate): update is MessageToolErrorUpdate =>
	isMessageToolUpdate(update) && update.subtype === MessageToolUpdateType.Error;

export const isMessageToolProgressUpdate = (
	update: MessageUpdate
): update is MessageToolProgressUpdate =>
	isMessageToolUpdate(update) && update.subtype === MessageToolUpdateType.Progress;

export const isMessageElicitationUpdate = (
	update: MessageUpdate
): update is MessageElicitationUpdate => update.type === MessageUpdateType.Elicitation;

export const isMessageElicitationRequestUpdate = (
	update: MessageUpdate
): update is MessageElicitationRequestUpdate =>
	isMessageElicitationUpdate(update) && update.subtype === MessageElicitationUpdateType.Request;

export const isMessageElicitationResolvedUpdate = (
	update: MessageUpdate
): update is MessageElicitationResolvedUpdate =>
	isMessageElicitationUpdate(update) && update.subtype === MessageElicitationUpdateType.Resolved;

export const isMessageCodeExecutionUpdate = (
	update: MessageUpdate
): update is MessageCodeExecutionUpdate => update.type === MessageUpdateType.CodeExecution;

export const isMessageCodeExecutionRequestUpdate = (
	update: MessageUpdate
): update is MessageCodeExecutionRequestUpdate =>
	isMessageCodeExecutionUpdate(update) && update.subtype === MessageCodeExecutionUpdateType.Request;

export const isMessageCodeExecutionResolvedUpdate = (
	update: MessageUpdate
): update is MessageCodeExecutionResolvedUpdate =>
	isMessageCodeExecutionUpdate(update) &&
	update.subtype === MessageCodeExecutionUpdateType.Resolved;

export const isMessageCodeExecutionOutputsUpdate = (
	update: MessageUpdate
): update is MessageCodeExecutionOutputsUpdate =>
	isMessageCodeExecutionUpdate(update) && update.subtype === MessageCodeExecutionUpdateType.Outputs;

export const isMessagePlanUpdate = (update: MessageUpdate): update is MessagePlanUpdate =>
	update.type === MessageUpdateType.Plan;

export const isMessageSubAgentUpdate = (update: MessageUpdate): update is MessageSubAgentUpdate =>
	update.type === MessageUpdateType.SubAgent;

export const isMessageBrowseUpdate = (update: MessageUpdate): update is MessageBrowseUpdate =>
	update.type === MessageUpdateType.Browse;

export const isMessageCompactionUpdate = (
	update: MessageUpdate
): update is MessageCompactionUpdate => update.type === MessageUpdateType.Compaction;

export const isMessageMemoryUpdate = (update: MessageUpdate): update is MessageMemoryUpdate =>
	update.type === MessageUpdateType.Memory;

export const isMessageAgentSessionUpdate = (
	update: MessageUpdate
): update is MessageAgentSessionUpdate => update.type === MessageUpdateType.AgentSession;

export const isMessageBackgroundTaskUpdate = (
	update: MessageUpdate
): update is MessageBackgroundTaskUpdate => update.type === MessageUpdateType.BackgroundTask;

const defaultSleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));
