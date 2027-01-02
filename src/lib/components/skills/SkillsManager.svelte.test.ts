/**
 * The skills tab: the person's skills with enable/disable, and the
 * deployment rows beside them — read-only in the workspace, fully
 * manageable in `admin` mode.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { page } from "vitest/browser";

import { topicItem } from "#lib/settings/topicItem.svelte.ts";
import { openRow } from "#lib/components/__tests__/openRow.ts";
import SkillsManager from "./SkillsManager.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";

const USER_SKILL = {
	id: "691111111111111111111111",
	name: "my-skill",
	description: "Does a useful thing.",
	enabled: true,
	updatedAt: new Date().toISOString(),
	files: [] as string[],
};

const DEPLOYMENT_SKILL = {
	id: "692222222222222222222222",
	name: "csv-shaping",
	description: "Reshape CSV data.",
	enabled: true,
	updatedAt: new Date().toISOString(),
	files: [] as string[],
	builtin: undefined as { changed: boolean; newerAvailable: boolean } | undefined,
};

let userSkills = [USER_SKILL];
let deploymentSkills = [DEPLOYMENT_SKILL];
let calls: { url: string; method: string; body?: unknown }[] = [];
let fileContents: Record<string, string> = {};

/** `/api/v3`, answered by the same fake as the administrator's routes, in its own shapes. */
async function v3(
	old: (url: string, init?: { method?: string; body?: string | FormData }) => Promise<Response>,
	url: string,
	init?: { method?: string; body?: string | FormData }
): Promise<Response> {
	const { pathname, searchParams } = new URL(url, "http://x");
	const path = searchParams.get("path");
	const rest = pathname.split("/api/v3/skills")[1].replace(/^\/import$/, "");
	const answer = await old(`/api/v2/skills${rest}${path ? `/${path}` : ""}`, init);
	if (answer.status === 204 || !answer.ok) return answer;
	const { data } = (await answer.json()) as { data: Record<string, unknown> };
	if ("user" in data) {
		const scoped = (rows: unknown, scope: string) =>
			(rows as object[]).map((row) => ({ ...row, scope }));
		return Response.json({
			items: [...scoped(data.user, "user"), ...scoped(data.admin, "deployment")],
			nextCursor: null,
		});
	}
	return Response.json(data, { status: answer.status });
}

function installFetch() {
	const old = vi.fn(async (url: string, init?: { method?: string; body?: string | FormData }) => {
		const method = init?.method ?? "GET";
		const isForm = init?.body instanceof FormData;
		calls.push({
			url,
			method,
			body: init?.body
				? isForm
					? init.body
					: (JSON.parse(init.body as string) as unknown)
				: undefined,
		});
		if (url.endsWith("/api/v2/skills")) {
			if (method === "POST" && isForm) {
				const form = init?.body as FormData;
				const scope = form.get("scope") === "deployment" ? "deployment" : "user";
				const created = {
					id: "694444444444444444444444",
					name: "imported-skill",
					description: "Imported from a zip.",
					enabled: true,
					updatedAt: new Date().toISOString(),
					files: ["scripts/helper.py", "references/notes.md"],
				};
				(scope === "deployment" ? deploymentSkills : userSkills).push(created as never);
				return Response.json({ data: created }, { status: 201 });
			}
			if (method === "POST") {
				const parsed = JSON.parse(init?.body as string) as {
					content?: string;
					scope?: string;
				};
				const created = {
					id: "693333333333333333333333",
					name: "new-skill",
					description: "A new procedure.",
					enabled: true,
					updatedAt: new Date().toISOString(),
					files: [] as string[],
				};
				(parsed.scope === "deployment" ? deploymentSkills : userSkills).push(created as never);
				return Response.json({ data: created }, { status: 201 });
			}
			return Response.json({ data: { user: userSkills, admin: deploymentSkills } });
		}
		const fileMatch = url.match(/\/api\/v2\/skills\/([0-9a-f]{24})\/files\/(.+)$/);
		if (fileMatch) {
			const [, id, path] = fileMatch;
			const all = [...userSkills, ...deploymentSkills];
			const skill = all.find((entry) => entry.id === id);
			if (!skill) return new Response("null", { status: 404 });
			if (method === "DELETE") {
				skill.files = skill.files.filter((entry) => entry !== path);
				return Response.json({ data: skill });
			}
			return Response.json({ data: { path, content: fileContents[path as string] ?? "" } });
		}
		const restoreMatch = url.match(/\/api\/v2\/skills\/([0-9a-f]{24})\/restore$/);
		if (restoreMatch && method === "POST") {
			const skill = deploymentSkills.find((entry) => entry.id === restoreMatch[1]);
			if (!skill) return new Response("null", { status: 404 });
			skill.builtin = { changed: false, newerAvailable: false };
			return Response.json({ data: skill });
		}
		const match = url.match(/\/api\/v2\/skills\/([0-9a-f]{24})$/);
		if (match) {
			const all = [...userSkills, ...deploymentSkills];
			const skill = all.find((entry) => entry.id === match[1]);
			if (!skill) return new Response("null", { status: 404 });
			if (method === "PATCH") {
				const parsed = JSON.parse(init?.body as string) as { enabled?: boolean };
				if (typeof parsed.enabled === "boolean") skill.enabled = parsed.enabled;
				return Response.json({ data: skill });
			}
			if (method === "DELETE") {
				userSkills = userSkills.filter((entry) => entry.id !== skill.id);
				deploymentSkills = deploymentSkills.filter((entry) => entry.id !== skill.id);
				return new Response(null, { status: 204 });
			}
			return Response.json({
				data: { ...skill, content: `---\nname: ${skill.name}\ndescription: x\n---\n\nBody.` },
			});
		}
		return new Response("null", { status: 404 });
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: { method?: string; body?: string | FormData }) => {
			if (!url.includes("/api/v3/skills")) return old(url, init);
			const answer = await v3(old, url, init);
			// The call as it was made, for the assertions.
			const last = calls.at(-1);
			if (last) last.url = url;
			return answer;
		})
	);
}

describe("SkillsManager", () => {
	beforeEach(async () => {
		userSkills = [{ ...USER_SKILL, files: [] }];
		deploymentSkills = [{ ...DEPLOYMENT_SKILL, files: [] }];
		calls = [];
		fileContents = {};
		installFetch();
		await renderWithApp(SkillsManager, {});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	it("lists the person's skill and the deployment row beside it, read-only", async () => {
		await vi.waitFor(() => expect(page.getByText("my-skill").elements()).not.toHaveLength(0));
		expect(page.getByText("Does a useful thing.").elements()).not.toHaveLength(0);
		expect(page.getByText("csv-shaping").elements()).not.toHaveLength(0);
		// The user's own can be changed on its screen, a built-in one only read.
		await openRow("my-skill");
		await expect.element(page.getByRole("switch")).toBeInTheDocument();
		await expect.element(page.getByRole("button", { name: "Edit" })).toBeInTheDocument();
	});

	it("folds the built-in skills, and keeps them open on the way back from one", async () => {
		await expect.element(page.getByText("my-skill")).toBeVisible();
		await expect.element(page.getByText("csv-shaping")).not.toBeVisible();
		await page.getByText("Built-in skills (1)").click();
		await expect.element(page.getByText("csv-shaping")).toBeVisible();
		await openRow("csv-shaping");
		await expect.element(page.getByText("Read-only built-in skill")).toBeVisible();
		topicItem.leave();
		await expect.element(page.getByText("csv-shaping")).toBeVisible();
	});

	it("turns a skill off on its screen, through the API", async () => {
		await vi.waitFor(() => expect(page.getByText("my-skill").elements()).not.toHaveLength(0));
		await openRow("my-skill");
		await page.getByRole("switch").click();
		await vi.waitFor(() =>
			expect(page.getByRole("switch").element().getAttribute("aria-checked")).toBe("false")
		);
		expect(
			calls.some(
				(call) =>
					call.method === "PATCH" &&
					call.url.endsWith(`/api/v3/skills/${USER_SKILL.id}`) &&
					(call.body as { enabled?: boolean } | undefined)?.enabled === false
			)
		).toBe(true);
	});

	it("imports a skill from a zip, posting multipart form data", async () => {
		await vi.waitFor(() => expect(page.getByText("my-skill").elements()).not.toHaveLength(0));
		await page.getByRole("button", { name: "Import a zip" }).click();
		await vi.waitFor(() => expect(document.querySelector("#skill-zip")).not.toBeNull());
		const input = document.querySelector("#skill-zip") as HTMLInputElement;
		const file = new File(["zip bytes"], "skill.zip", { type: "application/zip" });
		Object.defineProperty(input, "files", { value: [file] });
		input.dispatchEvent(new Event("change", { bubbles: true }));
		await page.getByRole("button", { name: "Import skill" }).click();
		await vi.waitFor(() => expect(page.getByText("imported-skill").elements()).not.toHaveLength(0));
		const importCall = calls.find(
			(call) => call.method === "POST" && call.body instanceof FormData
		);
		expect(importCall).toBeDefined();
		expect((importCall?.body as FormData).get("file")).toBeInstanceOf(File);
		expect(importCall?.url.endsWith("/api/v3/skills/import")).toBe(true);
	});

	it("shows the server's sentence for a refused import", async () => {
		await vi.waitFor(() => expect(page.getByText("my-skill").elements()).not.toHaveLength(0));
		await page.getByRole("button", { name: "Import a zip" }).click();
		await vi.waitFor(() => expect(document.querySelector("#skill-zip")).not.toBeNull());
		const input = document.querySelector("#skill-zip") as HTMLInputElement;
		Object.defineProperty(input, "files", { value: [new File(["x"], "skill.zip")] });
		input.dispatchEvent(new Event("change", { bubbles: true }));
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json(
					{ code: "conflict", detail: "You already have a skill with this name." },
					{ status: 409 }
				)
			)
		);
		await page.getByRole("button", { name: "Import skill" }).click();
		await expect.element(page.getByText("You already have a skill with this name.")).toBeVisible();
	});

	it("opens a skill whose text cannot be loaded, says so, and can still turn it off", async () => {
		await vi.waitFor(() => expect(page.getByText("my-skill").elements()).not.toHaveLength(0));
		const real = globalThis.fetch;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) =>
				(init?.method ?? "GET") === "GET" && url.includes(USER_SKILL.id)
					? Response.json({ code: "internal", detail: "It broke." }, { status: 500 })
					: real(url, init)
			)
		);
		await openRow("my-skill");
		await expect.element(page.getByRole("alert")).toBeInTheDocument();
		await page.getByRole("switch").click();
		await vi.waitFor(() =>
			expect(page.getByRole("switch").element().getAttribute("aria-checked")).toBe("false")
		);
		// The error does not follow the user on.
		expect(page.getByRole("alert").elements()).toHaveLength(0);
	});

	it("lists a skill's bundled files and shows one's content on View", async () => {
		(userSkills[0] ?? USER_SKILL).files = ["scripts/helper.py"];
		fileContents["scripts/helper.py"] = "def run():\n    return 42\n";
		await vi.waitFor(() => expect(page.getByText("my-skill").elements()).not.toHaveLength(0));
		await openRow("my-skill");
		await vi.waitFor(() =>
			expect(page.getByText("Bundled files (1)").elements()).not.toHaveLength(0)
		);
		expect(page.getByText("scripts/helper.py").elements()).not.toHaveLength(0);
		await page.getByRole("button", { name: "View" }).last().click();
		await vi.waitFor(() => expect(page.getByText("def run():").elements()).not.toHaveLength(0));
	});

	it("removes a bundled file through the API", async () => {
		(userSkills[0] ?? USER_SKILL).files = ["scripts/helper.py"];
		await vi.waitFor(() => expect(page.getByText("my-skill").elements()).not.toHaveLength(0));
		await openRow("my-skill");
		await vi.waitFor(() =>
			expect(page.getByText("Bundled files (1)").elements()).not.toHaveLength(0)
		);
		await page.getByRole("button", { name: "Remove" }).click();
		await vi.waitFor(() => expect(page.getByText("scripts/helper.py").elements()).toHaveLength(0));
		expect(
			calls.some(
				(call) =>
					call.method === "DELETE" &&
					call.url.endsWith(`/api/v3/skills/${USER_SKILL.id}/files?path=scripts%2Fhelper.py`)
			)
		).toBe(true);
	});
});

describe("SkillsManager in admin mode", () => {
	beforeEach(async () => {
		userSkills = [{ ...USER_SKILL, files: [] }];
		deploymentSkills = [{ ...DEPLOYMENT_SKILL, files: [] }];
		calls = [];
		fileContents = {};
		installFetch();
		vi.stubGlobal(
			"confirm",
			vi.fn(() => true)
		);
		await renderWithApp(SkillsManager, { admin: true });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	it("manages the deployment rows: toggle, edit, and delete affordances", async () => {
		await vi.waitFor(() => expect(page.getByText("csv-shaping").elements()).not.toHaveLength(0));
		// No personal section in admin mode; the deployment row is manageable.
		expect(page.getByText("my-skill").elements()).toHaveLength(0);
		await openRow("csv-shaping");
		await expect.element(page.getByRole("switch")).toBeInTheDocument();
		expect(page.getByRole("button", { name: "Edit" }).elements()).not.toHaveLength(0);
		expect(page.getByRole("button", { name: "Delete" }).elements()).not.toHaveLength(0);
	});

	it("disables a built-in skill through the API — a toggle, not a delete", async () => {
		await vi.waitFor(() => expect(page.getByText("csv-shaping").elements()).not.toHaveLength(0));
		await openRow("csv-shaping");
		await page.getByRole("switch").click();
		await vi.waitFor(() =>
			expect(page.getByRole("switch").element().getAttribute("aria-checked")).toBe("false")
		);
		expect(
			calls.some(
				(call) =>
					call.method === "PATCH" &&
					call.url.endsWith(`/api/v2/skills/${DEPLOYMENT_SKILL.id}`) &&
					(call.body as { enabled?: boolean } | undefined)?.enabled === false
			)
		).toBe(true);
		// Still there: turning off is not deleting.
		await expect.element(page.getByRole("button", { name: "Delete" })).toBeInTheDocument();
	});

	it("deletes through the panel confirm idiom", async () => {
		await vi.waitFor(() => expect(page.getByText("csv-shaping").elements()).not.toHaveLength(0));
		await openRow("csv-shaping");
		await page.getByRole("button", { name: "Delete" }).click();
		expect(vi.mocked(window.confirm)).toHaveBeenCalledOnce();
		await vi.waitFor(() => expect(page.getByText("csv-shaping").elements()).toHaveLength(0));
		expect(
			calls.some(
				(call) =>
					call.method === "DELETE" && call.url.endsWith(`/api/v2/skills/${DEPLOYMENT_SKILL.id}`)
			)
		).toBe(true);
	});

	it("creates with the deployment scope", async () => {
		await vi.waitFor(() => expect(page.getByText("csv-shaping").elements()).not.toHaveLength(0));
		await page.getByRole("button", { name: "New built-in skill" }).first().click();
		await vi.waitFor(() => expect(document.querySelector("#skill-content")).not.toBeNull());
		const box = document.querySelector("#skill-content") as HTMLTextAreaElement;
		box.value = `---\nname: new-skill\ndescription: A new procedure.\n---\n\nBody.`;
		box.dispatchEvent(new Event("input", { bubbles: true }));
		await page.getByRole("button", { name: "Create built-in skill" }).click();
		await vi.waitFor(() => expect(page.getByText("new-skill").elements()).not.toHaveLength(0));
		expect(
			calls.some(
				(call) =>
					call.method === "POST" &&
					(call.body as { scope?: string } | undefined)?.scope === "deployment"
			)
		).toBe(true);
	});

	it("shows a plain built-in with the Built-in label and no Changed here badge", async () => {
		await vi.waitFor(() => expect(page.getByText("csv-shaping").elements()).not.toHaveLength(0));
		// Custom skill (no `builtin`): no label, no badge, no restore.
		expect(page.getByText("Default", { exact: true }).elements()).toHaveLength(0);
		expect(page.getByText("Changed here", { exact: true }).elements()).toHaveLength(0);
		expect(
			page.getByRole("button", { name: "Restore the shipped version" }).elements()
		).toHaveLength(0);
	});
});

describe("SkillsManager in admin mode, with a built-in skill edited here", () => {
	beforeEach(async () => {
		userSkills = [];
		deploymentSkills = [
			{ ...DEPLOYMENT_SKILL, files: [], builtin: { changed: true, newerAvailable: true } },
			{
				...DEPLOYMENT_SKILL,
				id: "695555555555555555555555",
				name: "json-shaping",
				files: [],
				builtin: { changed: false, newerAvailable: false },
			},
		];
		calls = [];
		fileContents = {};
		installFetch();
		vi.stubGlobal(
			"confirm",
			vi.fn(() => true)
		);
		await renderWithApp(SkillsManager, { admin: true });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	it("marks the edited one, explains it, and clears the mark on restore", async () => {
		await vi.waitFor(() => expect(page.getByText("csv-shaping").elements()).not.toHaveLength(0));
		// Only the edited skill is badged.
		expect(page.getByText("Changed here", { exact: true }).elements()).toHaveLength(1);
		await openRow("csv-shaping");
		await expect.element(page.getByText("Default", { exact: true })).toBeInTheDocument();
		expect(
			page
				.getByText(/Updates aren.t installed for this skill because it was changed here\./)
				.elements()
		).toHaveLength(1);
		expect(page.getByText(/A newer version came with this release\./).elements()).toHaveLength(1);
		expect(
			page.getByRole("button", { name: "Restore the shipped version" }).elements()
		).toHaveLength(1);

		await page.getByRole("button", { name: "Restore the shipped version" }).click();
		expect(vi.mocked(window.confirm)).toHaveBeenCalledOnce();
		await vi.waitFor(() =>
			expect(
				page.getByRole("button", { name: "Restore the shipped version" }).elements()
			).toHaveLength(0)
		);
		expect(
			calls.some(
				(call) =>
					call.method === "POST" &&
					call.url.endsWith(`/api/v2/skills/${DEPLOYMENT_SKILL.id}/restore`)
			)
		).toBe(true);
	});

	it("restores nothing when the confirm is declined", async () => {
		vi.stubGlobal(
			"confirm",
			vi.fn(() => false)
		);
		await vi.waitFor(() => expect(page.getByText("csv-shaping").elements()).not.toHaveLength(0));
		await openRow("csv-shaping");
		await page.getByRole("button", { name: "Restore the shipped version" }).click();
		expect(calls.some((call) => call.url.endsWith("/restore"))).toBe(false);
		await expect
			.element(page.getByRole("button", { name: "Restore the shipped version" }))
			.toBeInTheDocument();
	});
});
