/**
 * On an instance without sign-in, the screens that keep something of an account's do not tell the
 * visitor that they were signed out.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Component } from "svelte";
import ProjectsManager from "#lib/components/projects/ProjectsManager.svelte";
import KnowledgeManager from "#lib/components/knowledge/KnowledgeManager.svelte";
import MemoryManager from "#lib/components/memory/MemoryManager.svelte";
import SkillsManager from "#lib/components/skills/SkillsManager.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";

vi.mock("#lib/stores/settings.ts", async () => {
	const { writable } = await import("svelte/store");
	const settings = writable({ memoryEnabled: true });
	return { useSettingsStore: () => settings };
});

const SCREENS: [string, Component<Record<string, never>>, string][] = [
	["projects", ProjectsManager as never, "Something went wrong (401). Try again."],
	["knowledge", KnowledgeManager as never, "Login required"],
	["memory", MemoryManager as never, "Login required"],
	["skills", SkillsManager as never, "Login required"],
];

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("without sign-in", () => {
	it.each(SCREENS)("%s says what it said before", async (_, screen, said) => {
		vi.stubGlobal("fetch", async () =>
			Response.json({ code: "unauthenticated", detail: "Sign in to continue." }, { status: 401 })
		);
		await renderWithApp(screen, {}, { page: { data: { loginEnabled: false } } });

		await vi.waitFor(() => expect(document.body.textContent).toContain(said));
		expect(document.body.textContent).not.toContain("signed out");
	});
});
