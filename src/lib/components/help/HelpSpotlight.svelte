<!--
	macOS Spotlight-style interactive Help Guide for Cerea.

	Features:
	- Instant as-you-type search over Cerea's embedded help KB (`GET /api/v2/help`),
	  extracted from `docs/*.md` and live application source code.
	- Split preview pane showing the selected documentation passage with a direct
	  "Go to page" link into the app.
	- "Ask AI" mode powered by Cerea's available models (`POST /api/v2/help/ask`),
	  streaming grounded answers with clickable source citations and graceful
	  fallback when no model is available.
	- Triggered by `⌘/` / `Ctrl+/` (or `F1`), the bottom sidebar Help button, or
	  typing `/help` in the chat composer.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { base } from "#lib/utils/base.ts";
	import { goto } from "$app/navigation";
	import { onDestroy, onMount, tick } from "svelte";
	import { helpSpotlight } from "#lib/stores/helpSpotlight.svelte.ts";
	import { marked } from "marked";
	import DOMPurify from "isomorphic-dompurify";
	import LucideSearch from "~icons/lucide/search";
	import LucideSparkles from "~icons/lucide/sparkles";
	import LucideArrowRight from "~icons/lucide/arrow-right";
	import LucideArrowLeft from "~icons/lucide/arrow-left";
	import LucideBookOpen from "~icons/lucide/book-open";
	import LucideX from "~icons/lucide/x";
	import LucideCornerDownLeft from "~icons/lucide/corner-down-left";
	import LucideLoaderCircle from "~icons/lucide/loader-circle";
	import LucideKeyboard from "~icons/lucide/keyboard";
	import LucideCompass from "~icons/lucide/compass";

	interface HelpEntryResult {
		id: string;
		title: string;
		section: string;
		category: string;
		headings: string[];
		text: string;
		keywords: string[];
		route: string;
		source: string;
		score: number;
		snippet: string;
	}

	interface HelpCitation {
		id: string;
		title: string;
		section: string;
		category: string;
		route: string;
		snippet: string;
	}

	interface HelpModelOption {
		id: string;
		name: string;
	}

	interface AskTurn {
		question: string;
		answer: string;
		sources: HelpCitation[];
		fallback?: "no-model" | "empty-response";
		error?: string;
		modelId?: string;
	}

	type Mode = "search" | "ask";

	let mode = $state<Mode>("search");
	let query = $state("");
	let results = $state<HelpEntryResult[]>([]);
	let activeIndex = $state(0);
	let loadingSearch = $state(false);
	let kbCount = $state(0);
	let availableModels = $state<HelpModelOption[]>([]);
	let selectedModelId = $state("");

	let askTurns = $state<AskTurn[]>([]);
	let asking = $state(false);
	let askInput = $state("");

	let searchEl: HTMLInputElement | undefined = $state();
	let askEl: HTMLInputElement | undefined = $state();
	let searchAbort: AbortController | undefined;
	let askAbort: AbortController | undefined;
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;
	let lastHandledSeq = 0;

	const selectedResult = $derived(results[activeIndex] ?? results[0]);

	const suggestedQuestions = $derived([
		m["help.suggest.projects"](),
		m["help.suggest.connectors"](),
		m["help.suggest.shortcuts"](),
		m["help.suggest.python"](),
	]);

	function cancelPending() {
		clearTimeout(debounceTimer);
		searchAbort?.abort();
		askAbort?.abort();
	}

	async function fetchSearch(q: string) {
		searchAbort?.abort();
		const controller = new AbortController();
		searchAbort = controller;
		loadingSearch = true;
		try {
			const res = await fetch(`${base}/api/v2/help?q=${encodeURIComponent(q)}&limit=14`, {
				signal: controller.signal,
			});
			if (!res.ok) return;
			const data = (await res.json()) as {
				results?: HelpEntryResult[];
				stats?: { entries?: number };
				models?: HelpModelOption[];
			};
			if (controller.signal.aborted) return;
			results = data.results ?? [];
			activeIndex = 0;
			if (typeof data.stats?.entries === "number") kbCount = data.stats.entries;
			if (Array.isArray(data.models)) {
				availableModels = data.models;
				if (!selectedModelId && data.models[0]) selectedModelId = data.models[0].id;
			}
		} catch (err) {
			if ((err as { name?: string })?.name === "AbortError") return;
		} finally {
			if (!controller.signal.aborted) loadingSearch = false;
		}
	}

	function scheduleSearch(q: string) {
		clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => void fetchSearch(q), q.trim() ? 90 : 0);
	}

	async function askQuestion(rawQuestion: string) {
		const question = rawQuestion.trim();
		if (!question || asking) return;
		mode = "ask";
		askInput = "";
		asking = true;
		askAbort?.abort();
		const controller = new AbortController();
		askAbort = controller;

		const history = askTurns.slice(-2).flatMap((t) => [
			{ role: "user" as const, content: t.question },
			...(t.answer ? [{ role: "assistant" as const, content: t.answer }] : []),
		]);

		const turnIndex = askTurns.length;
		askTurns = [...askTurns, { question, answer: "", sources: [] }];

		try {
			const res = await fetch(`${base}/api/v2/help/ask`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					question,
					modelId: selectedModelId || undefined,
					history,
				}),
				signal: controller.signal,
			});
			if (!res.ok || !res.body) {
				askTurns[turnIndex] = {
					...askTurns[turnIndex],
					error: m["help.ask.error"](),
				};
				return;
			}

			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";

			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let nl = buffer.indexOf("\n");
				while (nl !== -1) {
					const line = buffer.slice(0, nl).trim();
					buffer = buffer.slice(nl + 1);
					if (line) {
						try {
							const ev = JSON.parse(line) as {
								type: string;
								sources?: HelpCitation[];
								modelId?: string;
								text?: string;
								reason?: "no-model" | "empty-response";
								message?: string;
							};
							if (ev.type === "sources") {
								askTurns[turnIndex] = {
									...askTurns[turnIndex],
									sources: ev.sources ?? [],
									modelId: ev.modelId,
								};
							} else if (ev.type === "token" && ev.text) {
								askTurns[turnIndex] = {
									...askTurns[turnIndex],
									answer: askTurns[turnIndex].answer + ev.text,
								};
							} else if (ev.type === "fallback" && ev.reason) {
								askTurns[turnIndex] = {
									...askTurns[turnIndex],
									fallback: ev.reason,
								};
							} else if (ev.type === "error") {
								askTurns[turnIndex] = {
									...askTurns[turnIndex],
									error: ev.message ?? m["help.ask.error"](),
								};
							}
						} catch {
							// Ignore malformed stream line
						}
					}
					nl = buffer.indexOf("\n");
				}
			}
		} catch (err) {
			if ((err as { name?: string })?.name === "AbortError") return;
			askTurns[turnIndex] = {
				...askTurns[turnIndex],
				error: m["help.ask.error"](),
			};
		} finally {
			if (!controller.signal.aborted) {
				asking = false;
				await tick();
				askEl?.focus();
			}
		}
	}

	function goToRoute(route: string) {
		helpSpotlight.hide();
		void goto(`${base}${route}`);
	}

	function close() {
		cancelPending();
		helpSpotlight.hide();
	}

	function onSearchKeydown(event: KeyboardEvent) {
		if (event.key === "ArrowDown") {
			event.preventDefault();
			if (results.length > 0) activeIndex = Math.min(results.length - 1, activeIndex + 1);
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			if (results.length > 0) activeIndex = Math.max(0, activeIndex - 1);
		} else if (event.key === "Tab" && query.trim()) {
			event.preventDefault();
			void askQuestion(query);
		} else if (event.key === "Enter") {
			event.preventDefault();
			if (query.trim() && results.length === 0) {
				void askQuestion(query);
			} else if (selectedResult?.route) {
				goToRoute(selectedResult.route);
			} else if (query.trim()) {
				void askQuestion(query);
			}
		}
		void tick().then(() =>
			document.getElementById(`help-opt-${activeIndex}`)?.scrollIntoView({ block: "nearest" })
		);
	}

	$effect(() => {
		if (!helpSpotlight.open) return;
		if (helpSpotlight.seq === lastHandledSeq) return;
		lastHandledSeq = helpSpotlight.seq;

		query = helpSpotlight.initialQuery;
		askTurns = [];
		activeIndex = 0;

		void fetchSearch(query);

		if (helpSpotlight.autoAsk && query.trim()) {
			void askQuestion(query);
		} else {
			mode = "search";
			void tick().then(() => searchEl?.focus());
		}
	});

	$effect(() => {
		if (!helpSpotlight.open || mode !== "search") return;
		scheduleSearch(query);
	});

	onMount(() => {
		const onKey = (event: KeyboardEvent) => {
			const isSlashShortcut =
				(event.key === "/" || event.code === "Slash") &&
				(event.metaKey || event.ctrlKey) &&
				!event.altKey &&
				!event.shiftKey;
			const isF1 = event.key === "F1" && !event.metaKey && !event.ctrlKey && !event.altKey;

			if (event.key === "Escape" && helpSpotlight.open) {
				event.preventDefault();
				event.stopPropagation();
				close();
				return;
			}
			if (!isSlashShortcut && !isF1) return;
			// Do not hijack keys while another modal (CommandPalette, etc.) holds focus.
			if (!helpSpotlight.open && document.getElementById("app")?.hasAttribute("inert")) return;
			event.preventDefault();
			helpSpotlight.toggle();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	onDestroy(() => cancelPending());

	function previewHtml(text: string): string {
		return DOMPurify.sanitize(marked.parse(text, { async: false, breaks: true }));
	}
</script>

{#if helpSpotlight.open}
	<!-- Backdrop -->
	<div
		class="fixed inset-0 z-50 flex items-start justify-center bg-black/35 px-4 pt-[10vh] backdrop-blur-[3px] max-sm:pt-6"
		role="presentation"
		onpointerdown={(e) => {
			if (e.target === e.currentTarget) close();
		}}
		data-testid="help-spotlight-backdrop"
	>
		<!-- Spotlight panel -->
		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="help-spotlight-title"
			data-testid="help-spotlight"
			class="flex max-h-[78vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-line bg-raised shadow-2xl"
		>
			<h2 id="help-spotlight-title" class="sr-only">{m["help.title"]()}</h2>

			<!-- Top search bar -->
			<div class="flex items-center gap-2.5 border-b border-line px-4 py-3">
				{#if mode === "ask"}
					<button
						type="button"
						onclick={() => {
							mode = "search";
							void tick().then(() => searchEl?.focus());
						}}
						class="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
						aria-label={m["help.back_to_search"]()}
						title={m["help.back_to_search"]()}
					>
						<LucideArrowLeft class="size-4" />
					</button>
					<LucideSparkles class="size-5 shrink-0 text-blue-600" />
					<input
						bind:this={askEl}
						bind:value={askInput}
						type="text"
						autocomplete="off"
						placeholder={m["help.ask.follow_up_placeholder"]()}
						class="w-full bg-transparent text-base text-ink outline-hidden placeholder:text-ink-faint"
						onkeydown={(e) => {
							if (e.key === "Enter" && askInput.trim()) {
								e.preventDefault();
								void askQuestion(askInput);
							}
						}}
						data-testid="help-ask-input"
					/>
					<button
						type="button"
						disabled={!askInput.trim() || asking}
						onclick={() => void askQuestion(askInput)}
						class="flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent-solid px-3 text-xs font-medium text-white disabled:opacity-40"
					>
						{#if asking}
							<LucideLoaderCircle class="size-3.5 animate-spin" />
						{:else}
							<LucideCornerDownLeft class="size-3.5" />
						{/if}
						{m["help.ask.send"]()}
					</button>
				{:else}
					<LucideSearch class="size-5 shrink-0 text-ink-faint" />
					<input
						bind:this={searchEl}
						bind:value={query}
						onkeydown={onSearchKeydown}
						type="text"
						role="combobox"
						aria-expanded="true"
						aria-controls="help-results-list"
						aria-activedescendant={results.length ? `help-opt-${activeIndex}` : undefined}
						autocomplete="off"
						spellcheck="false"
						placeholder={m["help.placeholder"]()}
						class="w-full bg-transparent text-base text-ink outline-hidden placeholder:text-ink-faint"
						data-testid="help-search-input"
					/>
					{#if query}
						<button
							type="button"
							onclick={() => {
								query = "";
								void tick().then(() => searchEl?.focus());
							}}
							class="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-hover hover:text-ink"
							aria-label={m["help.clear"]()}
						>
							<LucideX class="size-3.5" />
						</button>
					{/if}
					{#if query.trim()}
						<button
							type="button"
							onclick={() => void askQuestion(query)}
							class="flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-accent-solid px-2.5 text-xs font-medium text-white hover:opacity-90"
							data-testid="help-ask-button"
						>
							<LucideSparkles class="size-3.5" />
							{m["help.ask_ai"]()}
						</button>
					{/if}
				{/if}
				<button
					type="button"
					onclick={close}
					class="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-faint hover:bg-hover hover:text-ink"
					aria-label={m["help.close"]()}
				>
					<LucideX class="size-4" />
				</button>
			</div>

			<!-- Body -->
			{#if mode === "ask"}
				<div class="scrollbar-custom flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
					{#if availableModels.length > 1}
						<div class="flex items-center justify-end gap-2 text-xs text-ink-faint">
							<label for="help-model-select">{m["help.model_label"]()}</label>
							<select
								id="help-model-select"
								bind:value={selectedModelId}
								class="rounded-md border border-line bg-surface px-2 py-1 text-xs text-ink outline-hidden"
							>
								{#each availableModels as model (model.id)}
									<option value={model.id}>{model.name}</option>
								{/each}
							</select>
						</div>
					{/if}

					{#each askTurns as turn, idx (`${idx}-${turn.question}`)}
						<div class="flex flex-col gap-2.5">
							<p class="text-sm font-semibold text-ink">{turn.question}</p>

							{#if turn.error}
								<p class="rounded-lg border border-line bg-sunken px-3 py-2 text-sm text-ink-muted">
									{turn.error}
								</p>
							{:else if turn.fallback}
								<div class="rounded-xl border border-line bg-sunken p-3 text-sm text-ink-muted">
									<p class="mb-2 font-medium text-ink">
										{turn.fallback === "no-model"
											? m["help.ask.no_model"]()
											: m["help.ask.empty_fallback"]()}
									</p>
									{#if turn.sources.length > 0}
										<div class="flex flex-col gap-2">
											{#each turn.sources.slice(0, 3) as src (src.id)}
												<div class="rounded-lg border border-line bg-raised p-2.5">
													<div class="mb-1 flex items-center justify-between gap-2">
														<span class="font-medium text-ink">{src.title}</span>
														<button
															type="button"
															onclick={() => goToRoute(src.route)}
															class="flex items-center gap-1 text-xs text-blue-600 hover:underline"
														>
															{m["help.go_to_page"]()}
															<LucideArrowRight class="size-3" />
														</button>
													</div>
													<p class="text-xs text-ink-muted">{src.snippet}</p>
												</div>
											{/each}
										</div>
									{/if}
								</div>
							{:else if turn.answer}
								<div
									class="prose prose-sm max-w-none text-ink dark:prose-invert"
									data-testid="help-ask-answer"
								>
									<!-- eslint-disable-next-line svelte/no-at-html-tags -->
									{@html previewHtml(turn.answer)}
								</div>
							{:else if asking && idx === askTurns.length - 1}
								<div class="flex items-center gap-2 text-sm text-ink-faint">
									<LucideLoaderCircle class="size-4 animate-spin" />
									{m["help.ask.thinking"]()}
								</div>
							{/if}

							{#if turn.sources.length > 0 && !turn.fallback}
								<div class="flex flex-wrap gap-1.5 pt-1">
									{#each turn.sources as src, sIdx (src.id)}
										<button
											type="button"
											onclick={() => goToRoute(src.route)}
											class="inline-flex items-center gap-1 rounded-full border border-line bg-sunken px-2.5 py-1 text-xs text-ink-muted transition-colors hover:bg-hover hover:text-ink"
										>
											<span class="font-semibold text-ink-faint">[{sIdx + 1}]</span>
											<span class="max-w-[14rem] truncate">{src.title}</span>
											<LucideArrowRight class="size-3 shrink-0" />
										</button>
									{/each}
								</div>
							{/if}
						</div>
					{/each}
				</div>
			{:else}
				<div class="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
					<!-- Left: instant results list -->
					<div
						id="help-results-list"
						role="listbox"
						aria-label={m["help.title"]()}
						class="scrollbar-custom flex max-h-[55vh] flex-col gap-0.5 overflow-y-auto border-line p-2 md:border-r"
					>
						{#if query.trim()}
							<button
								type="button"
								onclick={() => void askQuestion(query)}
								class="mb-1 flex w-full items-center gap-2.5 rounded-xl bg-sunken px-3 py-2.5 text-left text-sm transition-colors hover:bg-hover"
								data-testid="help-ask-row"
							>
								<LucideSparkles class="size-4 shrink-0 text-blue-600" />
								<span class="min-w-0 flex-1 truncate font-medium text-ink">
									{m["help.ask_row"]({ query: query.trim() })}
								</span>
								<span class="shrink-0 rounded bg-raised px-1.5 py-0.5 text-[11px] text-ink-faint">
									{m["help.key.tab"]()}
								</span>
							</button>
						{:else}
							<p class="px-2.5 pt-1 pb-1.5 text-xs font-medium text-ink-faint">
								{m["help.suggested_heading"]()}
							</p>
							<div class="mb-2 flex flex-col gap-0.5">
								{#each suggestedQuestions as suggestion (suggestion)}
									<button
										type="button"
										onclick={() => void askQuestion(suggestion)}
										class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-ink-muted hover:bg-hover hover:text-ink"
									>
										<LucideSparkles class="size-3.5 shrink-0 text-blue-600" />
										<span class="truncate">{suggestion}</span>
									</button>
								{/each}
							</div>
							<p class="px-2.5 pt-1 pb-1 text-xs font-medium text-ink-faint">
								{m["help.topics_heading"]()}
							</p>
						{/if}

						{#if loadingSearch && results.length === 0}
							<div class="flex items-center gap-2 px-3 py-6 text-sm text-ink-faint">
								<LucideLoaderCircle class="size-4 animate-spin" />
								{m["help.searching"]()}
							</div>
						{:else}
							{#each results as item, index (item.id)}
								<button
									type="button"
									id="help-opt-{index}"
									role="option"
									aria-selected={index === activeIndex}
									data-testid="help-option"
									class="flex w-full flex-col gap-0.5 rounded-xl px-3 py-2 text-left transition-colors {index ===
									activeIndex
										? 'bg-selected text-ink'
										: 'text-ink-muted hover:bg-hover hover:text-ink'}"
									onmousemove={() => (activeIndex = index)}
									onclick={() => {
										activeIndex = index;
										if (window.matchMedia("(max-width: 767px)").matches) {
											goToRoute(item.route);
										}
									}}
									ondblclick={() => goToRoute(item.route)}
								>
									<span class="flex items-center gap-2">
										<LucideBookOpen class="size-3.5 shrink-0 text-ink-faint" />
										<span class="min-w-0 flex-1 truncate text-sm font-medium text-ink">
											{item.title}
										</span>
										<span class="shrink-0 text-[11px] text-ink-faint">{item.category}</span>
									</span>
									<span class="truncate pl-5.5 text-xs text-ink-faint">{item.section}</span>
								</button>
							{:else}
								<p class="px-3 py-6 text-center text-sm text-ink-faint">
									{m["help.empty"]()}
								</p>
							{/each}
						{/if}
					</div>

					<!-- Right: Spotlight preview pane -->
					<div class="scrollbar-custom hidden max-h-[55vh] flex-col overflow-y-auto p-4 md:flex">
						{#if selectedResult}
							<div class="mb-3 flex items-start justify-between gap-3 border-b border-line pb-3">
								<div class="min-w-0">
									<p class="text-xs font-medium text-ink-faint">
										{selectedResult.category} · {selectedResult.section}
									</p>
									<h3 class="mt-0.5 text-base font-semibold text-ink">
										{selectedResult.title}
									</h3>
								</div>
								<button
									type="button"
									onclick={() => goToRoute(selectedResult.route)}
									class="flex shrink-0 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover"
								>
									<LucideCompass class="size-3.5" />
									{m["help.go_to_page"]()}
								</button>
							</div>
							<div class="prose prose-sm max-w-none text-ink dark:prose-invert">
								<!-- eslint-disable-next-line svelte/no-at-html-tags -->
								{@html previewHtml(selectedResult.text)}
							</div>
							<p class="mt-4 border-t border-line pt-2 text-[11px] text-ink-faint">
								{selectedResult.source}
							</p>
						{:else}
							<div class="flex flex-1 flex-col items-center justify-center gap-2 text-center text-ink-faint">
								<LucideKeyboard class="size-6 opacity-60" />
								<p class="text-sm">{m["help.preview_empty"]()}</p>
							</div>
						{/if}
					</div>
				</div>
			{/if}

			<!-- Footer hints -->
			<div
				class="flex items-center justify-between gap-2 border-t border-line bg-sunken/50 px-4 py-2 text-[11px] text-ink-faint"
			>
				<div class="flex items-center gap-3">
					<span>↑↓ {m["help.hint.navigate"]()}</span>
					<span>↵ {m["help.hint.open"]()}</span>
					<span>{m["help.key.tab"]()} {m["help.hint.ask"]()}</span>
					<span>{m["help.key.esc"]()} {m["help.hint.close"]()}</span>
				</div>
				{#if kbCount > 0}
					<span class="max-sm:hidden">{m["help.kb_count"]({ count: kbCount })}</span>
				{/if}
			</div>
		</div>
	</div>
{/if}
