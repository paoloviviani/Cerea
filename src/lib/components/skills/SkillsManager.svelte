<!--
	Skills, as a workspace tab — and, with `admin`, as the admin panel's
	Skills section.

	Four views in one screen rather than four pages — list, create, edit and
	one skill's body — mirroring KnowledgeManager's `view` switching for the
	same reason: somebody managing skills is doing one task and should not
	lose their place at each step. The dialog language is the MCP one
	(`overlay/styles.ts`); the shape is sparse on purpose, plumbing with a
	face rather than a showcase.

	One component for both surfaces, told apart by a prop: the workspace tab
	manages the person's own skills beside the deployment's read-only rows,
	while `admin` manages the deployment rows themselves — same validation
	rules (frontmatter name+description required, body cap, enforced
	server-side), same endpoints (`POST` with `scope: "deployment"`,
	`PATCH`/`DELETE` by id with the server's admin gate). The delete idiom
	follows the surface: the workspace's two-step arm here, the admin
	panel's `confirm()` there (matching the connectors section).
-->
<script lang="ts">
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonCard from "#lib/components/skeleton/SkeletonCard.svelte";
	import { onMount, untrack } from "svelte";
	import { deploymentSkills, ownSkills, type SkillRow } from "./skillsApi.ts";
	import { thrownSentence } from "#lib/utils/apiV3Sentence.ts";
	import { saveNote } from "#lib/settings/saveNote.svelte.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import LucidePlus from "~icons/lucide/plus";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucideEye from "~icons/lucide/eye";
	import LucideFileText from "~icons/lucide/file-text";
	import LucideUpload from "~icons/lucide/upload";
	import { offerItem } from "#lib/settings/topicItem.svelte.ts";
	import ItemRow, { ROWS } from "#lib/components/settings/ItemRow.svelte";
	import LearnMore from "#lib/components/settings/LearnMore.svelte";
	import Switch from "#lib/components/Switch.svelte";
	import * as s from "#lib/components/overlay/styles.ts";

	type UserSkill = SkillRow;

	/**
	 * One deployment-scope row: the same shape as a user skill (it is the
	 * same collection), read-only in the workspace tab and fully manageable
	 * in `admin` mode.
	 */
	type DeploymentSkill = UserSkill;

	interface Props {
		/** Open straight onto one user skill, for `/resources?tab=skills&id=…`. */
		initialId?: string;
		/**
		 * Manage the deployment's skills rather than the person's own: the
		 * admin panel's Skills section. Same component, because the rows are
		 * the same shape and the endpoints are the same family.
		 */
		admin?: boolean;
	}

	let { initialId, admin = false }: Props = $props();

	const skillsApi = untrack(() => (admin ? deploymentSkills : ownSkills));

	type View = "list" | "create" | "edit" | "detail" | "admin" | "import";
	// Read once: `initialId` is the address somebody arrived on. A `$derived`
	// here would drag them back to the detail view every time they navigated
	// to the list inside the manager.
	let view = $state<View>(untrack(() => (initialId ? "detail" : "list")));

	let userSkills = $state<UserSkill[]>([]);
	let adminSkills = $state<DeploymentSkill[]>([]);
	/** Folded until asked for; kept here so that coming back from a skill finds it as it was. */
	let builtinOpen = $state(false);
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let failure = $state<string | null>(null);

	// The create/edit form holds raw SKILL.md text: what is stored is what
	// was typed, frontmatter included, so a skill ports out unchanged.
	let formContent = $state("");
	/** The text as it was when the form opened. */
	let openedContent = $state("");
	let formError = $state<string | null>(null);
	let formBusy = $state(false);
	let editing = $state<UserSkill | null>(null);
	// Which list the row being edited came from — the save writes back there.
	let editingDeployment = $state(false);

	// One skill's body, fetched on demand — the list carries frontmatter only.
	let detailName = $state("");
	let detailDescription = $state("");
	let detailContent = $state("");
	let detailFiles = $state<string[]>([]);
	let detailId = $state("");
	let detailLoading = $state(false);
	let detailReadOnly = $state(false);

	// A bundled file's content, fetched and shown inline under its row.
	let openFilePath = $state<string | null>(null);
	let openFileContent = $state("");
	let openFileLoading = $state(false);
	let fileError = $state<string | null>(null);

	// The zip-import form: a file picker plus the same scope the create form uses.
	let importFile = $state<File | null>(null);
	let importError = $state<string | null>(null);
	let importBusy = $state(false);

	// Two-step delete: the first click arms, the second confirms.
	let deleteArmed = $state<string | null>(null);

	/** The open skill, where it is this screen's to change. */
	const mine = $derived(
		view === "detail" && !detailReadOnly
			? (admin ? adminSkills : userSkills).find((skill) => skill.id === detailId)
			: undefined
	);
	const stateOf = (skill: UserSkill) =>
		skill.enabled ? null : { label: m["skills.manager.off"]() };

	const PLACEHOLDER = m["skills.manager.form.placeholder"]();

	async function load() {
		failure = null;
		try {
			const listed = await skillsApi.list();
			userSkills = listed.user;
			adminSkills = listed.deployment;
		} catch (err) {
			failure = thrownSentence(err, m["skills.manager.load_failed"]());
		} finally {
			loading = false;
		}
	}

	// `onMount`, not the component body: this manager also renders as a page
	// body, which runs on the server, where a relative fetch has no origin
	// to resolve against.
	onMount(() =>
		load().then(() => {
			if (initialId) void openDetail(initialId);
		})
	);

	function openCreate() {
		editing = null;
		editingDeployment = false;
		formContent = openedContent = "";
		formError = null;
		view = "create";
	}

	async function create() {
		if (!formContent.trim() || formBusy) return;
		formBusy = true;
		formError = null;
		try {
			const created = await skillsApi.create(formContent);
			if (admin) {
				adminSkills = [...adminSkills, created].sort((a, b) => a.name.localeCompare(b.name));
			} else {
				userSkills = [...userSkills, created].sort((a, b) => a.name.localeCompare(b.name));
			}
			view = "list";
		} catch (err) {
			formError = thrownSentence(err, m["skills.manager.create_failed"]());
		} finally {
			formBusy = false;
		}
	}

	async function openEdit(skill: UserSkill, deployment = false) {
		editing = skill;
		editingDeployment = deployment;
		formError = null;
		formBusy = false;
		try {
			formContent = openedContent = (await skillsApi.get(skill.id)).content;
			view = "edit";
		} catch (err) {
			failure = thrownSentence(err, m["skills.manager.skill_load_failed"]());
		}
	}

	async function saveEdit() {
		if (!editing || !formContent.trim() || formBusy) return;
		formBusy = true;
		formError = null;
		try {
			const updated = await skillsApi.update(editing.id, { content: formContent });
			if (editingDeployment) {
				adminSkills = adminSkills.map((skill) => (skill.id === editing?.id ? updated : skill));
			} else {
				userSkills = userSkills.map((skill) => (skill.id === editing?.id ? updated : skill));
			}
			editing = null;
			editingDeployment = false;
			view = "list";
		} catch (err) {
			formError = thrownSentence(err, m["skills.manager.save_failed"]());
		} finally {
			formBusy = false;
		}
	}

	async function toggle(skill: UserSkill, deployment = false) {
		failure = null;
		saveNote.clear();
		try {
			const updated = await skillsApi.update(skill.id, { enabled: !skill.enabled });
			if (deployment) {
				adminSkills = adminSkills.map((entry) => (entry.id === skill.id ? updated : entry));
			} else {
				userSkills = userSkills.map((entry) => (entry.id === skill.id ? updated : entry));
			}
			saveNote.show();
		} catch (err) {
			failure = thrownSentence(err, m["skills.manager.change_failed"]());
		}
	}

	async function restore(skill: UserSkill) {
		// Replaces everybody's copy, so name that before doing it.
		if (!confirm(m["skills.manager.restore_confirm"]({ name: skill.name }))) return;
		failure = null;
		try {
			const restored = await deploymentSkills.restore(skill.id);
			adminSkills = adminSkills.map((entry) => (entry.id === skill.id ? restored : entry));
			if (detailId === skill.id) await openDetail(skill.id);
		} catch (err) {
			failure = thrownSentence(err, m["skills.manager.restore_failed"]());
		}
	}

	async function confirmDelete(skill: UserSkill, deployment = false) {
		if (deployment && admin) {
			// The admin panel's idiom: a `confirm()` naming the blast radius,
			// matching the connectors section.
			if (!confirm(m["skills.manager.remove_confirm"]({ name: skill.name }))) {
				return;
			}
			try {
				await skillsApi.remove(skill.id);
				adminSkills = adminSkills.filter((entry) => entry.id !== skill.id);
				if (detailId === skill.id) back();
				if (editing?.id === skill.id) {
					editing = null;
					editingDeployment = false;
					view = "list";
				}
			} catch (err) {
				failure = thrownSentence(err, m["skills.manager.delete_failed"]());
			}
			return;
		}
		if (deleteArmed !== skill.id) {
			deleteArmed = skill.id;
			return;
		}
		deleteArmed = null;
		try {
			await skillsApi.remove(skill.id);
			userSkills = userSkills.filter((entry) => entry.id !== skill.id);
			if (detailId === skill.id) back();
			if (editing?.id === skill.id) {
				editing = null;
				view = "list";
			}
		} catch (err) {
			failure = thrownSentence(err, m["skills.manager.delete_failed"]());
		}
	}

	async function openDetail(id: string) {
		failure = null;
		detailLoading = true;
		detailReadOnly = false;
		openFilePath = null;
		fileError = null;
		// The row already says enough to open its screen: a text that cannot be loaded does not
		// keep anybody from turning the skill off or deleting it.
		const listed = (admin ? adminSkills : userSkills).find((skill) => skill.id === id);
		if (listed) {
			detailId = id;
			detailName = listed.name;
			detailDescription = listed.description;
			detailFiles = listed.files;
			detailContent = "";
			view = "detail";
		}
		try {
			const loaded = await skillsApi.get(id);
			if (listed && (view !== "detail" || detailId !== id)) return;
			detailName = loaded.name;
			detailDescription = loaded.description;
			detailContent = loaded.content;
			detailFiles = loaded.files;
			detailId = loaded.id;
			view = "detail";
		} catch (err) {
			if (listed && (view !== "detail" || detailId !== id)) return;
			failure = thrownSentence(err, m["skills.manager.skill_load_failed"]());
			if (!listed) view = "list";
		} finally {
			detailLoading = false;
		}
	}

	async function openAdmin(id: string) {
		failure = null;
		detailLoading = true;
		detailReadOnly = true;
		openFilePath = null;
		fileError = null;
		try {
			const loaded = await skillsApi.get(id);
			detailName = loaded.name;
			detailDescription = loaded.description;
			detailContent = loaded.content;
			detailFiles = loaded.files;
			detailId = loaded.id;
			view = "admin";
		} catch (err) {
			failure = thrownSentence(err, m["skills.manager.skill_load_failed"]());
		} finally {
			detailLoading = false;
		}
	}

	async function viewFile(path: string) {
		if (openFilePath === path) {
			openFilePath = null;
			return;
		}
		openFilePath = path;
		openFileLoading = true;
		fileError = null;
		try {
			openFileContent = (await skillsApi.file(detailId, path)).content;
		} catch (err) {
			fileError = thrownSentence(err, m["skills.manager.file_load_failed"]());
			openFilePath = null;
		} finally {
			openFileLoading = false;
		}
	}

	async function removeFile(path: string) {
		fileError = null;
		try {
			const updated = await skillsApi.removeFile(detailId, path);
			detailFiles = updated.files;
			if (openFilePath === path) openFilePath = null;
			const list = detailReadOnly ? adminSkills : userSkills;
			const patched = list.map((entry) => (entry.id === detailId ? updated : entry));
			if (detailReadOnly) adminSkills = patched;
			else userSkills = patched;
		} catch (err) {
			fileError = thrownSentence(err, m["skills.manager.file_remove_failed"]());
		}
	}

	function openImport() {
		importFile = null;
		importError = null;
		importBusy = false;
		view = "import";
	}

	async function importZip() {
		if (!importFile || importBusy) return;
		importBusy = true;
		importError = null;
		try {
			const created = await skillsApi.import(importFile);
			if (admin) {
				adminSkills = [...adminSkills, created].sort((a, b) => a.name.localeCompare(b.name));
			} else {
				userSkills = [...userSkills, created].sort((a, b) => a.name.localeCompare(b.name));
			}
			view = "list";
		} catch (err) {
			importError = thrownSentence(err, m["skills.manager.import_failed"]());
		} finally {
			importBusy = false;
		}
	}

	function itemTitle(): string {
		if (view === "create")
			return admin ? m["skills.manager.new_builtin"]() : m["skills.manager.new_skill"]();
		if (view === "edit")
			return m["skills.manager.edit_title"]({
				name: editing?.name ?? m["skills.manager.edit_fallback"](),
			});
		if (view === "import")
			return admin ? m["skills.manager.import.title_admin"]() : m["skills.manager.import.title"]();
		return detailName;
	}
	offerItem(() =>
		view === "list"
			? null
			: {
					title: itemTitle(),
					close: back,
					dirty: (view === "create" || view === "edit") && formContent !== openedContent,
				}
	);

	function back() {
		failure = null;
		editing = null;
		editingDeployment = false;
		deleteArmed = null;
		openFilePath = null;
		fileError = null;
		view = "list";
	}
</script>

{#snippet code(text: string)}<code>{text}</code>{/snippet}

<div class={s.EMBEDDED}>
	<div class={s.PANEL}>
		{#if view === "list"}
			<p class="mb-6 text-sm text-ink-muted">
				{admin ? m["skills.manager.subtitle_admin"]() : m["skills.manager.subtitle"]()}
			</p>
		{/if}

		{#if failure}
			<div class="{s.ERROR} mb-4" role="alert">{failure}</div>
		{/if}

		{#if view === "list"}
			{#if admin}
				<div class="mb-6 flex flex-wrap justify-end gap-2">
					<button onclick={openImport} class={s.SECONDARY}>
						<LucideUpload class="size-4" />
						{m["skills.manager.import_zip"]()}
					</button>
					<button onclick={openCreate} class={s.PRIMARY}>
						<LucidePlus class="size-4" />
						{m["skills.manager.new_builtin"]()}
					</button>
				</div>

				<div class="space-y-5">
					{#if sk.visible}
						<SkeletonBusy label={m["skills.manager.loading"]()}>
							<SkeletonCard count={3} />
						</SkeletonBusy>
					{:else if loading}
						<!-- inside the delay: nothing yet -->
					{:else if adminSkills.length === 0}
						<div class={s.EMPTY}>
							<LucideFileText class={s.EMPTY_ICON} />
							<p class={s.EMPTY_TITLE}>{m["skills.manager.admin.empty_title"]()}</p>
							<p class={s.EMPTY_DETAIL}>
								{m["skills.manager.empty.detail"]()}
							</p>
							<button onclick={openCreate} class={s.PRIMARY}>
								<LucidePlus class="size-4" />
								{m["skills.manager.new_builtin"]()}
							</button>
						</div>
					{:else}
						<ul class={ROWS}>
							{#each adminSkills as skill (skill.id)}
								<ItemRow
									title={skill.name}
									detail={skill.description}
									facts={[skill.builtin?.changed && m["skills.manager.changed_here"]()]}
									state={stateOf(skill)}
									testid="skill-row"
									onclick={() => void openDetail(skill.id)}
								/>
							{/each}
						</ul>
					{/if}

					<LearnMore>
						<p>{m["skills.manager.tips.admin.off"]()}</p>
						<p>{m["skills.manager.tips.admin.override"]()}</p>
						<p>{m["skills.manager.tips.python"]()}</p>
						<p>{m["skills.manager.tips.import"]()}</p>
					</LearnMore>
				</div>
			{:else}
				<div class="mb-6 flex flex-wrap justify-end gap-2">
					<button onclick={openImport} class={s.SECONDARY}>
						<LucideUpload class="size-4" />
						{m["skills.manager.import_zip"]()}
					</button>
					<button onclick={openCreate} class={s.PRIMARY}>
						<LucidePlus class="size-4" />
						{m["skills.manager.new_skill"]()}
					</button>
				</div>

				<div class="space-y-5">
					{#if sk.visible}
						<SkeletonBusy label={m["skills.manager.loading"]()}>
							<SkeletonCard count={3} />
						</SkeletonBusy>
					{:else if loading}
						<!-- inside the delay: nothing yet -->
					{:else}
						{#if userSkills.length === 0}
							<div class={s.EMPTY}>
								<LucideFileText class={s.EMPTY_ICON} />
								<p class={s.EMPTY_TITLE}>{m["skills.manager.empty.title"]()}</p>
								<p class={s.EMPTY_DETAIL}>
									{m["skills.manager.empty.detail"]()}
								</p>
								<button onclick={openCreate} class={s.PRIMARY}>
									<LucidePlus class="size-4" />
									{m["skills.manager.new_skill"]()}
								</button>
							</div>
						{:else}
							<div>
								<h3 class={s.SECTION_TITLE}>
									{m["skills.manager.user.heading"]({ count: userSkills.length })}
								</h3>
								<ul class={ROWS}>
									{#each userSkills as skill (skill.id)}
										<ItemRow
											title={skill.name}
											detail={skill.description}
											state={stateOf(skill)}
											testid="skill-row"
											onclick={() => void openDetail(skill.id)}
										/>
									{/each}
								</ul>
							</div>
						{/if}

						{#if adminSkills.length > 0}
							<details class="group" bind:open={builtinOpen} data-testid="builtin-skills">
								<summary
									class="flex min-h-8 w-fit cursor-pointer list-none items-center gap-1 rounded-md focus-visible:shadow-focus focus-visible:outline-hidden max-lg:min-h-11 [&::-webkit-details-marker]:hidden"
								>
									<h3 class="text-sm font-medium text-ink">
										{m["skills.manager.builtin.heading"]({ count: adminSkills.length })}
									</h3>
									<LucideChevronRight
										class="size-4 shrink-0 text-ink-faint transition-transform group-open:rotate-90"
									/>
								</summary>
								<ul class="{ROWS} mt-2">
									{#each adminSkills as skill (skill.id)}
										<ItemRow
											title={skill.name}
											detail={skill.description}
											state={null}
											testid="skill-row"
											onclick={() => void openAdmin(skill.id)}
										/>
									{/each}
								</ul>
							</details>
						{/if}
					{/if}

					<LearnMore>
						<p>{m["skills.manager.tips.mention"]()}</p>
						<p>{m["skills.manager.tips.auto"]()}</p>
						<p>{m["skills.manager.tips.python"]()}</p>
						<p>{m["skills.manager.tips.builtin"]()}</p>
						<p>{m["skills.manager.tips.import"]()}</p>
					</LearnMore>
				</div>
			{/if}
		{:else if view === "create" || view === "edit"}
			<p class="mb-4 text-sm text-ink-muted">
				<Rich
					parts={m["skills.manager.form.description"].parts({
						name: "name",
						description: "description",
					})}
					tags={{ code }}
				/>
				{#if admin}{m["skills.manager.form.admin_saved"]()}{/if}
			</p>
			{#if formError}
				<div class="{s.ERROR} mb-4" role="alert">{formError}</div>
			{/if}
			<label class={s.LABEL} for="skill-content">{m["skills.manager.form.file_label"]()}</label>
			<textarea
				id="skill-content"
				bind:value={formContent}
				rows={18}
				spellcheck={false}
				placeholder={PLACEHOLDER}
				class="{s.INPUT} font-mono text-xs"
			></textarea>
			<div class="mt-4 flex gap-2">
				{#if view === "create"}
					<button
						onclick={() => void create()}
						disabled={formBusy || !formContent.trim()}
						class={s.PRIMARY}
					>
						<LucidePlus class="size-4" />
						{formBusy
							? m["skills.manager.form.creating"]()
							: admin
								? m["skills.manager.form.create_builtin"]()
								: m["skills.manager.form.create"]()}
					</button>
				{:else}
					<button
						onclick={() => void saveEdit()}
						disabled={formBusy || !formContent.trim()}
						class={s.PRIMARY}
					>
						{formBusy ? m["skills.manager.form.saving"]() : m["skills.manager.form.save_changes"]()}
					</button>
				{/if}
				<button onclick={back} class={s.SECONDARY}>{m["skills.manager.cancel"]()}</button>
			</div>
		{:else if view === "import"}
			<p class="mb-4 text-sm text-ink-muted">
				<Rich
					parts={m["skills.manager.import.description"].parts({
						skill: "SKILL.md",
						scripts: "scripts/",
						references: "references/",
						assets: "assets/",
					})}
					tags={{ code }}
				/>
				{#if admin}{m["skills.manager.import.admin_imported"]()}{/if}
			</p>
			{#if importError}
				<div class="{s.ERROR} mb-4" role="alert">{importError}</div>
			{/if}
			<label class={s.LABEL} for="skill-zip">{m["skills.manager.import.zip_label"]()}</label>
			<input
				id="skill-zip"
				type="file"
				accept=".zip"
				onchange={(event) => {
					importFile = event.currentTarget.files?.[0] ?? null;
				}}
				class="{s.INPUT} file:mr-3 file:rounded-lg file:border-0 file:bg-sunken file:px-3 file:py-1.5 file:text-sm file:font-medium"
			/>
			<div class="mt-4 flex gap-2">
				<button
					onclick={() => void importZip()}
					disabled={importBusy || !importFile}
					class={s.PRIMARY}
				>
					<LucideUpload class="size-4" />
					{importBusy
						? m["skills.manager.import.importing"]()
						: admin
							? m["skills.manager.import.button_admin"]()
							: m["skills.manager.import.button"]()}
				</button>
				<button onclick={back} class={s.SECONDARY}>{m["skills.manager.cancel"]()}</button>
			</div>
		{:else if detailLoading}
			<p class="text-sm text-ink-faint">
				{m["skills.manager.detail.loading"]()}
			</p>
		{:else}
			{#if detailReadOnly}
				<span class="{s.PILL} {s.PILL_TONES.neutral} mb-2 inline-flex"
					>{m["skills.manager.detail.read_only"]()}</span
				>
			{/if}
			<p class="mb-4 text-sm text-ink-muted">{detailDescription}</p>
			{#if mine}
				{@const skill = mine}
				<div
					class="mb-4 flex min-h-13 items-center justify-between gap-3 rounded-lg border border-line bg-surface px-4 py-2.5"
				>
					<span class="text-ink"
						>{admin ? m["skills.manager.use_admin"]() : m["skills.manager.use"]()}</span
					>
					<Switch
						name="skill-enabled"
						label={admin ? m["skills.manager.use_admin"]() : m["skills.manager.use"]()}
						bind:checked={() => skill.enabled, () => void toggle(skill, admin)}
					/>
				</div>
				{#if skill.builtin}
					<p class="mb-3 text-xs text-ink-faint">{m["skills.manager.builtin.pill"]()}</p>
				{/if}
				{#if skill.builtin?.changed}
					<p class="mb-3 text-sm text-ink-muted">
						{m["skills.manager.changed_here_note"]()}
						{#if skill.builtin.newerAvailable}{m["skills.manager.newer_version_note"]()}{/if}
					</p>
				{/if}
				<div class="mb-4 flex flex-wrap gap-1.5">
					<button onclick={() => void openEdit(skill, admin)} class={s.CARD_ACTION}
						>{m["skills.manager.edit"]()}</button
					>
					{#if skill.builtin?.changed}
						<button onclick={() => void restore(skill)} class={s.CARD_ACTION}>
							{m["skills.manager.restore"]()}
						</button>
					{/if}
					<button onclick={() => void confirmDelete(skill, admin)} class={s.CARD_ACTION_DANGER}>
						<LucideTrash2 class="size-3.5" />
						{deleteArmed === skill.id
							? m["skills.manager.confirm_delete"]()
							: m["skills.manager.delete"]()}
					</button>
				</div>
			{/if}
			{#if detailContent}<pre
					class="scrollbar-custom max-h-[32rem] overflow-auto rounded-lg border border-line bg-sunken p-4 font-mono text-xs whitespace-pre-wrap text-ink">{detailContent}</pre>{/if}

			{#if detailFiles.length > 0}
				<div class="mt-4">
					<h4 class="mb-2 text-sm font-medium text-ink-muted">
						{m["skills.manager.detail.files"]({ count: detailFiles.length })}
					</h4>
					{#if fileError}
						<div class="{s.ERROR} mb-2" role="alert">{fileError}</div>
					{/if}
					<div class="space-y-1.5">
						{#each detailFiles as path (path)}
							<div class="rounded-lg border border-line">
								<div class="flex items-center justify-between gap-2 px-3 py-2">
									<span class="truncate font-mono text-xs text-ink-muted">{path}</span>
									<div class="flex shrink-0 gap-1.5">
										<button onclick={() => void viewFile(path)} class={s.CARD_ACTION}>
											<LucideEye class="size-3.5" />
											{openFilePath === path
												? m["skills.manager.detail.hide"]()
												: m["skills.manager.view"]()}
										</button>
										{#if !detailReadOnly}
											<button onclick={() => void removeFile(path)} class={s.CARD_DESTRUCTIVE}>
												<LucideTrash2 class="size-3.5" />
												{m["skills.manager.detail.remove"]()}
											</button>
										{/if}
									</div>
								</div>
								{#if openFilePath === path}
									<div class="border-t border-line px-3 py-2">
										{#if openFileLoading}
											<p class="text-xs text-ink-faint">
												{m["skills.manager.detail.file_loading"]()}
											</p>
										{:else}
											<pre
												class="scrollbar-custom max-h-64 overflow-auto text-xs whitespace-pre-wrap text-ink">{openFileContent}</pre>
										{/if}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				</div>
			{/if}
		{/if}
	</div>
</div>
