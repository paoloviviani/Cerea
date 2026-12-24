<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { formatNumber } from "#lib/i18n/format.ts";
	import { MessageToolUpdateType, type MessageToolUpdate } from "#lib/types/MessageUpdate.ts";
	import {
		isMessageToolCallUpdate,
		isMessageToolErrorUpdate,
		isMessageToolProgressUpdate,
		isMessageToolResultUpdate,
	} from "#lib/utils/messageUpdates.ts";
	import { formatToolProgressCount, formatToolProgressLines } from "#lib/utils/toolProgress.ts";
	import { ToolResultStatus, type ToolFront } from "#lib/types/Tool.ts";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideWrench from "~icons/lucide/wrench";
	import LucidePlug from "~icons/lucide/plug";
	import BlockWrapper from "./BlockWrapper.svelte";
	import { coordinationCall, getCodeSessionLinks } from "#lib/utils/codeSessionLinks.ts";
	import ImageLightbox from "./ImageLightbox.svelte";
	import ToolAppView from "./ToolAppView.svelte";
	import { askedConnectorNames, loadedFlags } from "./loadToolsResult.ts";
	import { toolStep } from "#lib/utils/toolStep.ts";

	interface Props {
		tool: MessageToolUpdate[];
		loading?: boolean;
		/** Off for a call made inside another run (NestedToolCalls), which shows no app view. */
		showApp?: boolean;
		/** Off while the row is folded into a run's summary: only its app view is left, in place. */
		showRow?: boolean;
	}

	let { tool, loading = false, showApp = true, showRow = true }: Props = $props();

	let isOpen = $state(false);

	// The card's input display. The fold normally keeps the Call's own
	// parameters current (a later Call with the real arguments replaces the
	// empty `pending` one), but a transcript that reached the card through a
	// path without that fold — a replay seam, an older client — can still
	// hold the empty Call beside a Result that names them. Where so, the
	// Result's parameters stand in: the input the call actually ran with.
	const callUpdate = $derived(tool.find(isMessageToolCallUpdate));
	const resultCall = $derived(tool.find(isMessageToolResultUpdate)?.result.call);
	const inputParameters = $derived.by(() => {
		const own = callUpdate?.call.parameters as Record<string, unknown> | undefined;
		if (own && Object.keys(own).length > 0) return own;
		const fromResult = resultCall?.parameters as Record<string, unknown> | undefined;
		return fromResult && Object.keys(fromResult).length > 0 ? fromResult : own;
	});

	// Between-session tools of a coding-agent transcript (`session_spawn`,
	// `session_send`, `session_read`, `session_cleanup`) read as what they did, with a link to the other session.
	// Only where an agent view provides the lookup; a refused call keeps the
	// plain card.
	const sessionLinks = getCodeSessionLinks();
	let coordination = $derived.by(() => {
		if (!sessionLinks) return null;
		const call = tool.find(isMessageToolCallUpdate);
		const result = tool.find(isMessageToolResultUpdate);
		const error = tool.find(isMessageToolErrorUpdate);
		const read = coordinationCall(
			call?.call.name,
			inputParameters,
			error
				? { text: undefined, failed: true }
				: result
					? {
							text:
								result.result.status === ToolResultStatus.Success
									? result.result.outputs.map((out) => getOutputText(out) ?? "").join("")
									: undefined,
							failed: result.result.status !== ToolResultStatus.Success,
						}
					: undefined
		);
		if (!read || read.state === "refused") return null;
		const known = read.sessionId ? sessionLinks.title(read.sessionId) : undefined;
		const title = read.title ?? known ?? m["chat.tool.other_session"]();
		const pending = read.state === "pending";
		const label =
			read.kind === "cleanup"
				? pending
					? m["chat.tool.cleaning"]()
					: m["chat.tool.cleaned"]()
				: read.kind === "send"
					? pending
						? m["chat.tool.sending"]()
						: m["chat.tool.sent"]()
					: read.kind === "read"
						? pending
							? m["chat.tool.reading"]()
							: m["chat.tool.read"]()
						: pending
							? m["chat.tool.spawning"]()
							: m["chat.tool.spawned"]();
		return {
			label,
			title,
			href: read.sessionId ? sessionLinks.href(read.sessionId) : undefined,
			autoApproved: read.autoApproved === true,
			cleaned: read.cleaned,
			remote: read.remote,
		};
	});

	let toolFnName = $derived(tool.find(isMessageToolCallUpdate)?.call.name);

	// `load_tools` (ADR 0104) is the assistant making a connector's tools available, not work
	// the person asked for: one quiet line ("Loaded Maps") instead of a card to open.
	const loadLine = $derived.by(() => {
		// Only Cerea's own: a connector may offer a tool of the same name.
		if (toolFnName !== "load_tools" || !callUpdate?.builtin) return null;
		const raw = expandJsonText(
			(inputParameters as Record<string, unknown> | undefined)?.connectors
		);
		const asked = askedConnectorNames(raw);
		if (asked.length === 0) return null;
		const result = tool.find(isMessageToolResultUpdate);
		const outputs = result?.result.status === ToolResultStatus.Success ? result.result.outputs : [];
		const text = outputs.map((out) => getOutputText(out) ?? "").join("\n");
		const failed = tool.some(isMessageToolErrorUpdate);
		const flags = failed ? asked.map(() => false) : loadedFlags(asked, text);
		const done = Boolean(result) || failed;
		const names = asked.join(", ");
		const label = !done
			? m["chat.tool.loading_connectors"]({ names })
			: flags.every(Boolean)
				? m["chat.tool.loaded_connectors"]({ names })
				: m["chat.tool.load_failed"]({ names: asked.filter((_, i) => !flags[i]).join(", ") });
		return { label, failed: done && !flags.every(Boolean) };
	});
	let toolError = $derived(tool.some(isMessageToolErrorUpdate));
	let toolDone = $derived(tool.some(isMessageToolResultUpdate));
	let isExecuting = $derived(!toolDone && !toolError && loading);
	// What was done, in words, for a tool Cerea knows; any other keeps its name. An agent
	// transcript reads the engines' names, a chat its own: never one for the other.
	// In a chat only a call marked as Cerea's own is worded: a connector may offer any of its names.
	const step = $derived(
		toolFnName && (sessionLinks || callUpdate?.builtin)
			? toolStep(
					toolFnName,
					inputParameters as Record<string, unknown> | undefined,
					toolError ||
						tool.some(
							(u) => isMessageToolResultUpdate(u) && u.result.status === ToolResultStatus.Error
						)
						? "failed"
						: toolDone
							? "done"
							: "running",
					{ agent: Boolean(sessionLinks) }
				)
			: null
	);
	let toolProgress = $derived.by(() => {
		for (let i = tool.length - 1; i >= 0; i -= 1) {
			const update = tool[i];
			if (isMessageToolProgressUpdate(update)) return update;
		}
		return undefined;
	});
	let progressCount = $derived.by(() => formatToolProgressCount(toolProgress));
	let progressLines = $derived.by(() => formatToolProgressLines(toolProgress));

	// A training run that syncs to Trackio prints its dashboard URL into the job
	// output, so the tool group that ran it is also the natural place to get back
	// to the dashboard after closing the pane.

	const availableTools: ToolFront[] = $derived.by(
		() => (page.data as { tools?: ToolFront[] } | undefined)?.tools ?? []
	);

	type ToolOutput = Record<string, unknown>;
	// An MCP tool's image arrives inline as base64 `data`; a coding-agent
	// machine's arrives as a `url` into the forwarder's attachment route
	// (PROTOCOL.md §7), so the stream never carries the bytes.
	type McpImageContent =
		| { type: "image"; data: string; mimeType: string; size?: number }
		| { type: "image"; url: string; mimeType: string; size?: number };

	// An object or array argument is stored as JSON text (see toolParams.ts);
	// show it as the structure it is. Text that is cut off ("… (N more characters)")
	// does not parse and stays as it is.
	const expandJsonText = (value: unknown): unknown => {
		if (typeof value !== "string" || !/^\s*[{[]/.test(value)) return value;
		try {
			const parsed: unknown = JSON.parse(value);
			return parsed !== null && typeof parsed === "object" ? parsed : value;
		} catch {
			return value;
		}
	};

	const formatInput = (parameters: unknown): string =>
		formatValue(
			parameters && typeof parameters === "object"
				? Object.fromEntries(
						Object.entries(parameters as Record<string, unknown>).map(([k, v]) => [
							k,
							expandJsonText(v),
						])
					)
				: parameters
		);

	const formatValue = (value: unknown): string => {
		if (value == null) return "";
		if (typeof value === "object") {
			try {
				return JSON.stringify(value, null, 2);
			} catch {
				return String(value);
			}
		}
		return String(value);
	};

	const getOutputText = (output: ToolOutput): string | undefined => {
		const maybeText = output["text"];
		if (typeof maybeText !== "string") return undefined;
		return maybeText;
	};

	// A `url` is loaded only if it is EXACTLY what agentImageUrl builds: the
	// image route for one 64-hex image of a computer's session. Any other
	// path — same-origin or not — is refused, because a tool result from a
	// remote MCP connector is also rendered here and must not be able to make
	// the browser send a cookie-bearing request to an endpoint of its choosing.
	const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const attachmentUrl = new RegExp(
		`^${escapedBase}/api/v3/agents/images\\?computerId=[0-9a-f]{24}&agentId=[A-Za-z0-9_.~!*'()%-]+&sha256=[0-9a-f]{64}$`
	);
	const isAttachmentUrl = (url: string): boolean => attachmentUrl.test(url);

	const isImageBlock = (value: unknown): value is McpImageContent => {
		if (typeof value !== "object" || value === null) return false;
		const obj = value as Record<string, unknown>;
		if (obj["type"] !== "image" || typeof obj["mimeType"] !== "string") return false;
		if (typeof obj["data"] === "string") return true;
		return typeof obj["url"] === "string" && isAttachmentUrl(obj["url"]);
	};

	const imageSrc = (image: McpImageContent): string =>
		"url" in image ? image.url : `data:${image.mimeType};base64,${image.data}`;

	const getImageBlocks = (output: ToolOutput): McpImageContent[] => {
		const blocks = output["content"];
		if (!Array.isArray(blocks)) return [];
		return blocks.filter(isImageBlock);
	};

	/** The images this side or the machine left out of a result, as counted by
	 * the timeline mapping (`imagesNotShown`), for the strip's "+N" chip. */
	const getImagesNotShown = (output: ToolOutput): number => {
		const count = output["imagesNotShown"];
		return typeof count === "number" && count > 0 ? count : 0;
	};

	const getMetadataEntries = (output: ToolOutput): Array<[string, unknown]> => {
		return Object.entries(output).filter(
			([key, value]) =>
				value != null && key !== "content" && key !== "text" && key !== "imagesNotShown"
		);
	};

	interface ParsedToolOutput {
		text?: string;
		images: McpImageContent[];
		metadata: Array<[string, unknown]>;
	}

	const parseToolOutputs = (outputs: ToolOutput[]): ParsedToolOutput[] =>
		outputs.map((output) => ({
			text: getOutputText(output),
			images: getImageBlocks(output),
			metadata: getMetadataEntries(output),
		}));

	// ── The collapsed card's thumbnail strip ──────────────────────────────
	//
	// Images are the point of some calls (a screenshot, a plot), so a folded
	// card shows the first few on their own line under the header. The
	// signal is the images themselves, never the tool's name. The bytes are
	// the ones the expanded card shows — scaled by CSS, never resized on the
	// server — so a large image waits for a tap instead of costing mobile
	// data, and every box is sized before its image arrives so the
	// transcript does not jump as they load.
	const STRIP_MAX = 3;
	/** Past this many bytes an image is not fetched until asked for. */
	const STRIP_LOAD_GATE_BYTES = 2 * 1024 * 1024;

	const imageKey = (image: McpImageContent): string => ("url" in image ? image.url : image.data);
	const formatMegabytes = (bytes: number): string =>
		m["chat.tool.size_mb"]({
			value: formatNumber(bytes / (1024 * 1024), {
				minimumFractionDigits: 1,
				maximumFractionDigits: 1,
			}),
		});

	// One entry per distinct image across the whole card: a browser tool
	// repeats the same screenshot, and the machine addresses it by its hash.
	let stripImages = $derived.by(() => {
		const seen = new Set<string>();
		const images: McpImageContent[] = [];
		for (const update of tool) {
			if (!isMessageToolResultUpdate(update) || update.result.status !== ToolResultStatus.Success)
				continue;
			for (const parsed of parseToolOutputs(update.result.outputs)) {
				for (const image of parsed.images) {
					const key = imageKey(image);
					if (seen.has(key)) continue;
					seen.add(key);
					images.push(image);
				}
			}
		}
		return images;
	});
	let stripNotShown = $derived(
		tool.reduce(
			(total, update) =>
				isMessageToolResultUpdate(update) && update.result.status === ToolResultStatus.Success
					? total + update.result.outputs.reduce((sum, out) => sum + getImagesNotShown(out), 0)
					: total,
			0
		)
	);
	let stripMore = $derived(Math.max(0, stripImages.length - STRIP_MAX) + stripNotShown);
	let stripVisible = $derived(stripImages.slice(0, STRIP_MAX));
	let stripLoaded = $state<Set<string>>(new Set());
	let lightboxSrc = $state<string | null>(null);
</script>

{#if loadLine}
	<BlockWrapper>
		<div
			data-testid="load-tools-line"
			class="flex max-w-full items-center gap-1 text-sm text-ink-faint select-none"
		>
			<LucidePlug class="size-3.5 shrink-0 text-ink-faint" />
			<span class="min-w-0 truncate" class:router-shimmer={isExecuting}>{loadLine.label}</span>
		</div>
	</BlockWrapper>
{:else if toolFnName}
	<BlockWrapper>
		<!-- Header row -->
		{#if showRow}
			<div class="flex max-w-full flex-col items-start gap-1 select-none">
				<div class="flex max-w-full items-center gap-1">
					<button
						type="button"
						class="group/header flex max-w-full cursor-pointer items-center gap-1 text-left whitespace-nowrap focus:outline-hidden"
						onclick={() => (isOpen = !isOpen)}
						aria-label={isOpen ? m["chat.tool.collapse"]() : m["chat.tool.expand"]()}
					>
						<!-- Errors here are often recoverable (the model retries or works around
				     them), so the header stays in the same muted gray as every other
				     state; the amber icon is the only signal until the row is expanded. -->
						<!-- One leading glyph, which says either what the row is or what
				     happened to it: a wrench for an ordinary call, the amber
				     triangle when it failed. Not both — the text beside it already
				     reads "Error calling tool", so nothing is lost by the swap, and
				     a second icon in a row that also carries a label, a name and a
				     chevron is where this stops being scannable. -->
						{#if toolError}
							<LucideTriangleAlert class="size-3.5 shrink-0 text-warn" />
						{:else}
							<LucideWrench
								class="size-3.5 shrink-0 text-ink-faint transition-colors group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300"
							/>
						{/if}
						<span
							class="{step && !coordination
								? ''
								: 'shrink-0'} text-sm font-medium transition-colors group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {isOpen
								? 'text-ink-muted'
								: 'text-ink-faint'}"
							class:router-shimmer={isExecuting}
							class:min-w-0={step && !coordination}
							class:truncate={step && !coordination}
							title={coordination ? undefined : step?.title}
							data-testid="tool-label"
						>
							{#if coordination}{coordination.label}{:else if step}{step.label}{:else}{toolError
									? m["chat.tool.error_calling"]()
									: toolDone
										? m["chat.tool.called"]()
										: m["chat.tool.calling"]()}{/if}
						</span>
						{#if !coordination && !step}
							<code
								class="min-w-0 truncate rounded-sm bg-sunken px-1 py-px font-mono text-xs text-ink-muted opacity-90"
							>
								{availableTools.find((entry) => entry.name === toolFnName)?.displayName ??
									toolFnName}
							</code>
						{/if}
						{#if isExecuting && progressCount}
							<span class="shrink-0 text-xs text-ink-faint tabular-nums">({progressCount})</span>
						{/if}
						{#if !coordination}
							<LucideChevronRight
								class="size-3.5 shrink-0 transition-all duration-200 group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {isOpen
									? 'rotate-90 text-ink-muted'
									: 'text-ink-faint'}"
							/>
						{/if}
					</button>
					{#if coordination}
						{#if coordination.href}
							<a
								href={coordination.href}
								class="min-w-0 truncate rounded-sm bg-sunken px-1 py-px text-xs text-ink-muted underline-offset-2 hover:underline"
								data-testid="session-link">{coordination.title}</a
							>
						{:else}
							<span class="min-w-0 truncate rounded-sm bg-sunken px-1 py-px text-xs text-ink-muted"
								>{coordination.title}</span
							>
						{/if}
						{#if coordination.autoApproved}
							<span
								class="shrink-0 rounded-sm bg-sunken px-1 py-px text-xs text-ink-muted"
								title={m["chat.tool.auto_approved_title"]()}
								data-testid="auto-approved-badge">{m["chat.tool.auto_approved"]()}</span
							>
						{/if}
						<button
							type="button"
							class="group/chevron shrink-0 cursor-pointer focus:outline-hidden"
							onclick={() => (isOpen = !isOpen)}
							aria-label={isOpen ? m["chat.tool.collapse"]() : m["chat.tool.expand"]()}
						>
							<LucideChevronRight
								class="size-3.5 transition-all duration-200 group-hover/chevron:text-gray-600 dark:group-hover/chevron:text-gray-300 {isOpen
									? 'rotate-90 text-ink-muted'
									: 'text-ink-faint'}"
							/>
						</button>
					{/if}
				</div>
				{#if coordination?.cleaned?.length || coordination?.remote?.length}
					<ul
						class="ml-6 flex min-w-0 flex-col gap-0.5 text-xs text-ink-muted"
						data-testid="cleanup-list"
					>
						{#each coordination.cleaned ?? [] as row (row.sessionId)}
							<li
								class="min-w-0 truncate"
								class:text-amber-600={row.problem}
								class:dark:text-amber-400={row.problem}
							>
								{#if row.problem}
									{m["chat.tool.cleanup_problem"]({
										title: row.title ?? m["chat.tool.other_session"](),
										problem: row.problem,
									})}
								{:else if row.stopped}
									{m["chat.tool.cleanup_stopped"]({
										title: row.title ?? m["chat.tool.other_session"](),
									})}
								{:else}
									{m["chat.tool.cleanup_deleted"]({
										title: row.title ?? m["chat.tool.other_session"](),
									})}
								{/if}
							</li>
						{/each}
						{#each coordination.remote ?? [] as note (note)}
							<li class="min-w-0 truncate text-warn">{note}</li>
						{/each}
					</ul>
				{/if}
				{#if isExecuting && progressLines.length}
					<div class="flex min-w-0 flex-col gap-0.5">
						{#each progressLines as line (line)}
							<span class="truncate text-xs text-ink-faint">{line}</span>
						{/each}
					</div>
				{/if}
			</div>
		{/if}

		{#if showRow && !isOpen && (stripImages.length > 0 || stripNotShown > 0)}
			<!-- Its own line under the header, which stays one line on a narrow
			     screen. Every box is size-12 whether or not its image has loaded
			     (or is waiting for a tap), so nothing moves when one does. -->
			<div class="mt-1.5 flex flex-wrap items-center gap-1.5" data-testid="tool-image-strip">
				{#each stripVisible as image, index (imageKey(image))}
					{@const key = imageKey(image)}
					{@const label = m["chat.tool.image_label"]({
						index: index + 1,
						total: stripImages.length,
					})}
					{#if typeof image.size === "number" && image.size > STRIP_LOAD_GATE_BYTES && !stripLoaded.has(key)}
						<button
							type="button"
							class="flex h-12 items-center rounded-md border border-line bg-sunken px-2 text-xs text-ink-faint hover:bg-hover"
							data-testid="tool-image-gated"
							aria-label={m["chat.tool.image_load"]({
								index: index + 1,
								total: stripImages.length,
								size: formatMegabytes(image.size),
							})}
							onclick={() => (stripLoaded = new Set(stripLoaded).add(key))}
						>
							{m["chat.tool.image_gated"]({ size: formatMegabytes(image.size) })}
						</button>
					{:else}
						<button
							type="button"
							class="size-12 shrink-0 overflow-hidden rounded-md border border-line bg-sunken"
							aria-label={m["chat.tool.image_view"]({
								index: index + 1,
								total: stripImages.length,
							})}
							onclick={() => (lightboxSrc = imageSrc(image))}
						>
							<img
								alt={label}
								class="size-full object-cover"
								loading="lazy"
								decoding="async"
								src={imageSrc(image)}
							/>
						</button>
					{/if}
				{/each}
				{#if stripMore > 0}
					<button
						type="button"
						class="flex h-12 min-w-12 items-center justify-center rounded-md bg-sunken px-2 text-xs font-medium text-ink-faint hover:bg-hover"
						title={m["chat.tool.more_images"]({ count: stripMore })}
						aria-label={m["chat.tool.more_images_expand"]({ count: stripMore })}
						data-testid="tool-image-more"
						onclick={() => (isOpen = true)}
					>
						+{stripMore}
					</button>
				{/if}
			</div>
		{/if}

		<!-- The page the tool linked to is the result: shown whether the row is folded or not, and
		     above the details, so that opening them does not move it. -->
		{#if showApp}
			<ToolAppView {tool} />
		{/if}

		<!-- Expandable content -->
		{#if showRow && isOpen}
			<div class="mt-2 mb-4 space-y-3 text-ink-faint">
				{#if step && !coordination}
					<p class="text-xs">
						{m["chat.step.tool_name"]()}
						<code class="rounded-sm bg-sunken px-1 py-px font-mono text-ink-muted"
							>{toolFnName}</code
						>
					</p>
				{/if}
				{#each tool as update, i (`${update.subtype}-${i}`)}
					{#if update.subtype === MessageToolUpdateType.Call}
						<div class="space-y-1">
							<div class="text-xs font-semibold text-ink-faint uppercase">
								{m["chat.tool.input"]()}
							</div>
							<pre
								class="rounded-lg bg-sunken p-2 font-mono text-xs break-all whitespace-pre-wrap">{formatInput(
									inputParameters
								)}</pre>
							{#if update.readOnlyNoAsk}
								<p class="text-xs">{m["chat.tool.read_only_ran"]()}</p>
							{/if}
						</div>
					{:else if update.subtype === MessageToolUpdateType.Error}
						<div class="space-y-1">
							<div class="text-xs font-semibold text-warn uppercase">
								{m["chat.tool.error"]()}
							</div>
							<pre
								class="rounded-lg bg-warn-subtle p-2 font-mono text-xs break-all whitespace-pre-wrap text-warn">{update.message}</pre>
						</div>
					{:else if isMessageToolResultUpdate(update) && update.result.status === ToolResultStatus.Success && update.result.display}
						<div class="space-y-1">
							<div class="text-xs font-semibold text-ink-faint uppercase">
								{m["chat.tool.output"]()}
							</div>
							{#each parseToolOutputs(update.result.outputs) as parsedOutput}
								<div class="space-y-2">
									{#if parsedOutput.text}
										<pre
											class="scrollbar-custom max-h-60 overflow-y-auto rounded-lg bg-sunken p-2 font-mono text-xs break-all whitespace-pre-wrap">{parsedOutput.text}</pre>
									{/if}

									{#if parsedOutput.images.length > 0}
										<div class="flex flex-wrap gap-2">
											{#each parsedOutput.images as image, imageIndex}
												<img
													alt={m["chat.tool.image_n"]({ index: imageIndex + 1 })}
													class="max-h-60 cursor-pointer rounded-sm border border-line"
													src={imageSrc(image)}
												/>
											{/each}
										</div>
									{/if}

									{#if parsedOutput.metadata.length > 0}
										<pre
											class="rounded-lg bg-sunken p-2 font-mono text-xs break-all whitespace-pre-wrap">{formatValue(
												Object.fromEntries(parsedOutput.metadata)
											)}</pre>
									{/if}
								</div>
							{/each}
						</div>
					{:else if isMessageToolResultUpdate(update) && update.result.status === ToolResultStatus.Error && update.result.display}
						<div class="space-y-1">
							<div class="text-xs font-semibold text-warn uppercase">
								{m["chat.tool.error"]()}
							</div>
							<pre
								class="rounded-lg bg-warn-subtle p-2 font-mono text-xs break-all whitespace-pre-wrap text-warn">{update
									.result.message}</pre>
						</div>
					{/if}
				{/each}
			</div>
		{/if}
	</BlockWrapper>
{/if}

{#if lightboxSrc}
	<ImageLightbox src={lightboxSrc} onclose={() => (lightboxSrc = null)} />
{/if}
