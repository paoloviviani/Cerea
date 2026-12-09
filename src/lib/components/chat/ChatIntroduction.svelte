<script lang="ts">
	import { onMount } from "svelte";
	import Logo from "$lib/components/icons/Logo.svelte";
	import type { Model } from "$lib/types/Model";
	import { m } from "$lib/paraglide/messages";
	import { usePublicConfig } from "$lib/utils/PublicConfig.svelte";

	const publicConfig = usePublicConfig();

	interface Props {
		currentModel: Model;
		onmessage?: (content: string) => void;
		/** Sits inside a box its caller centres (above the composer) instead of
		 * centring itself in the whole column. */
		docked?: boolean;
		children?: import("svelte").Snippet;
	}

	let { currentModel: _currentModel, onmessage, docked = false, children }: Props = $props();

	$effect(() => {
		// referenced to appease linter while UI blocks are commented out
		void _currentModel;
		void onmessage;
	});

	/**
	 * Rotating phrases printed in place of the app name on the new-chat
	 * screen — Turin dialect greetings, one per page load
	 * (PUBLIC_TURIN_PHRASES, "false" or empty restores the plain name
	 * every time). The parse tolerates the ways an env value can arrive: a
	 * quoted comma-separated list, a JSON array, or a single phrase with no
	 * separators at all.
	 */
	const phrases: string[] = (() => {
		const rawRaw = publicConfig.PUBLIC_TURIN_PHRASES?.trim();
		if (!rawRaw || rawRaw.toLowerCase() === "false") return [];
		// One matching pair of wrapping quotes comes off: dotenv strips them
		// on the path through .env.local, but a value set directly in a
		// compose `environment:` entry keeps them, and the first and last
		// phrase would otherwise carry a stray quote into the logo.
		const wrapped = rawRaw.length > 1 && (rawRaw.startsWith('"') || rawRaw.startsWith("'"));
		const raw = wrapped && rawRaw[rawRaw.length - 1] === rawRaw[0] ? rawRaw.slice(1, -1) : rawRaw;
		const list = raw.startsWith("[")
			? // JSON form: invalid JSON here means the deployment misconfigured
				// the variable, and the plain name is the right degradation.
				(() => {
					try {
						return JSON.parse(raw) as unknown;
					} catch {
						return [];
					}
				})()
			: raw.split(",");
		if (!Array.isArray(list)) return [];
		const trimmed = list
			.map((phrase) => (typeof phrase === "string" ? phrase.trim() : ""))
			.filter(Boolean);
		return trimmed;
	})();

	// Picked after hydration, not in the script body: the script runs on the
	// server too, and a Math.random() there would render one phrase in the
	// SSR payload and (usually) another after hydration — a mismatch warning
	// on every load. onMount is client-only, so the first paint carries the
	// plain name and the phrase lands right after; every refresh (a full
	// page load remounts) gets a new one. The name itself leads the
	// rotation: it is one of the things the logo says, not a bystander, and
	// it keeps the slot rendered even for a deployment with phrases off.
	let phrase = $state("");
	// The name is in the server HTML but the greeting replaces it right after hydration: keep that
	// slot invisible (same box, so nothing moves) until the greeting is picked, then reveal it once.
	let picked = $state(false);

	// What each built-in greeting means, for a user who has never met it. A phrase an
	// operator adds has no gloss here and is printed plain.
	const glosses: Record<string, () => string> = {
		"com'è?": () => m["chat.intro.gloss.how_is_it"](),
		"va bin": () => m["chat.intro.gloss.all_good"](),
		"facciamo che iniziare?": () => m["chat.intro.gloss.shall_we"](),
		"fuma c'anduma": () => m["chat.intro.gloss.lets_go"](),
	};
	let gloss = $derived(glosses[phrase.toLowerCase()]?.() ?? "");
	// A touch screen has no hover: a tap shows the gloss under the greeting.
	let glossOpen = $state(false);
	onMount(() => {
		const rotation = [publicConfig.PUBLIC_APP_NAME, ...phrases];
		phrase = rotation[Math.floor(Math.random() * rotation.length)] ?? "";
		picked = true;
	});
</script>

<div
	class={[
		"grid items-center justify-center gap-8 text-center",
		!docked && "my-auto -translate-y-16 md:-translate-y-12",
	]}
>
	<div
		class="flex max-w-full flex-col items-center justify-center gap-2 rounded-xl text-[1.6rem] font-semibold select-none md:flex-row md:gap-0 md:text-[2.55rem]"
	>
		<!-- Decorative while the name itself is the text beside it, so a screen
		     reader does not hear "Cerea logo, Cerea"; labelled once a phrase
		     replaces the name. -->
		<Logo
			classNames="h-[2.25rem] md:h-[3.25rem] w-auto flex-none md:mr-3"
			decorative={!phrase || phrase === publicConfig.PUBLIC_APP_NAME}
		/>
		<!-- On a phone the logo sits above the text: a phrase that wraps to two
		     lines would otherwise stretch its box to the full width and leave the
		     logo stranded at the left edge. From md up the pair is one row, and the
		     text box is `min-w-0` so a long phrase wraps inside the row. text-balance
		     evens out the lines. -->
		<!-- The picked phrase REPLACES the name, in the name's own type: it
		     says Cerea, Com'è?, Va bin — not a name with a whisper beside
		     it. Empty until onMount picks, so the SSR payload (pinned by
		     the SSR test) carries the name only. -->
		<span
			class={[
				"min-w-0 text-balance",
				picked
					? "opacity-100 transition-opacity duration-200 motion-reduce:transition-none"
					: "intro-pending",
			]}
			data-testid="intro-title"
		>
			{#if phrase && gloss}
				<span>
					<button
						type="button"
						class="cursor-help font-[inherit] select-none hover:text-gray-600 dark:hover:text-gray-300"
						title={gloss}
						aria-label="{phrase} — {gloss}"
						data-testid="intro-phrase"
						onclick={() => (glossOpen = !glossOpen)}
						onblur={() => (glossOpen = false)}
					>
						{phrase}
					</button>
				</span>
			{:else if phrase}
				{phrase}
			{:else}
				{publicConfig.PUBLIC_APP_NAME}
			{/if}
		</span>
	</div>
	{#if glossOpen}
		<span role="status" class="-mt-5 text-sm text-ink-muted" data-testid="intro-gloss">
			{gloss}
		</span>
	{/if}
	{@render children?.()}
	<!-- <div class="lg:col-span-1">
		<div>
			<div class="mb-3 flex items-center text-2xl font-semibold">
				<Logo classNames="mr-1 flex-none h-7 w-auto" />
				{publicConfig.PUBLIC_APP_NAME}
				<div
					class="ml-3 flex h-6 items-center rounded-lg border border-gray-100 bg-gray-50 px-2 text-base text-gray-400 dark:border-gray-700/60 dark:bg-gray-800"
				>
					{publicConfig.PUBLIC_VERSION}
				</div>
			</div>
			<p class="text-base text-gray-600 dark:text-gray-400">
				{publicConfig.PUBLIC_APP_DESCRIPTION ||
					"Making the community's best AI chat models available to everyone."}
			</p>
		</div>
	</div>
	<div class="lg:col-span-2 lg:pl-24">
		{#each JSON5.parse(publicConfig.PUBLIC_ANNOUNCEMENT_BANNERS || "[]") as banner}
			<AnnouncementBanner classNames="mb-4" title={banner.title}>
				<a
					target={banner.external ? "_blank" : "_self"}
					href={banner.linkHref}
					class="mr-2 flex items-center underline hover:no-underline">{banner.linkTitle}</a
				>
			</AnnouncementBanner>
		{/each}
		<div class="overflow-hidden rounded-xl border dark:border-gray-800">
			<div class="flex p-3">
				<div>
					<div class="text-sm text-gray-600 dark:text-gray-400">Current Model</div>
					<div class="flex items-center gap-1.5 font-semibold max-sm:text-smd">
						{#if currentModel.logoUrl}
							<img
								class="aspect-square size-4 rounded-sm border bg-white dark:border-gray-700"
								src={currentModel.logoUrl}
								alt=""
							/>
						{:else}
							<div
								class="size-4 rounded-sm border border-transparent bg-gray-300 dark:bg-gray-800"
							></div>
						{/if}
						{currentModel.displayName}
					</div>
				</div>
				<button
					type="button"
					onclick={() => goto(`/resources?tab=models&id=${currentModel.id}`)}
					aria-label="Settings"
					class="btn ml-auto flex h-7 w-7 self-start rounded-full bg-gray-100 p-1 text-xs hover:bg-gray-100 dark:border-gray-600 dark:bg-gray-800 dark:hover:bg-gray-600"
					><IconGear /></button
				>
			</div>
			<ModelCardMetadata variant="dark" model={currentModel} />
		</div>
	</div>
	<div class="h-40 sm:h-24"></div> -->
</div>

<style>
	/* Hidden until the greeting is picked after hydration. The animation is the fallback: with no
	   JavaScript, or a failed hydration, the app name shows after 600 ms anyway. */
	.intro-pending {
		opacity: 0;
		animation: intro-reveal 0s linear 600ms forwards;
	}
	@keyframes intro-reveal {
		to {
			opacity: 1;
		}
	}
</style>
