/**
 * The skills screen's calls. The user's own screen is on `/api/v3`; the administrator's stays on
 * the web's own routes, as deployment skills are not changed through the public API.
 */
import { m } from "#lib/paraglide/messages.js";
import { SKILL_CONTENT_MAX_CHARS } from "#lib/types/Skill.ts";
import { apiV3, ApiV3Error, type ApiV3Options } from "#lib/utils/apiV3.ts";
import { apiV3All } from "#lib/utils/apiV3Pages.ts";
import { accountSentence } from "#lib/utils/accountSentence.ts";
import { base } from "#lib/utils/base.ts";

export interface SkillRow {
	id: string;
	name: string;
	description: string;
	enabled: boolean;
	updatedAt: string;
	/** Bundled `scripts/`/`references/`/`assets/` paths — content fetched per file, on demand. */
	files: string[];
	/** Deployment rows that are built-in skills: where they stand against the shipped definition. */
	builtin?: { changed: boolean; newerAvailable: boolean };
}

export type SkillDetail = SkillRow & { content: string };

const id = encodeURIComponent;

async function admin<T>(
	path: string,
	init?: { method?: string; headers?: Record<string, string>; body?: string | FormData }
): Promise<T> {
	const response = await fetch(`${base}/api/v2/skills${path}`, init);
	if (!response.ok) {
		const parsed = (await response.json().catch(() => null)) as { message?: string } | null;
		throw new Error(
			parsed?.message ?? m["skills.manager.error_status"]({ status: response.status })
		);
	}
	const body = response.status === 204 ? undefined : ((await response.json()) as { data: unknown });
	return body?.data as T;
}

const json = (body: unknown, method = "POST") => ({
	method,
	headers: { "content-type": "application/json" },
	body: JSON.stringify(body),
});

/** A refusal becomes the sentence the screen shows. */
async function said<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (err) {
		if (!(err instanceof ApiV3Error)) throw err;
		if (err.mismatch && err.fields.includes("body.content")) {
			throw new Error(m["skills.manager.content_too_long"]({ max: SKILL_CONTENT_MAX_CHARS }), {
				cause: err,
			});
		}
		const withStatus = (status: number) => m["skills.manager.error_status"]({ status });
		const noAccount = () => m["app.login_required"]();
		throw new Error(accountSentence(err, "", noAccount, withStatus), { cause: err });
	}
}

const call = <T = void>(path: string, options?: ApiV3Options) =>
	said(apiV3<T>(`/skills${path}`, options));

const fileUrl = (skillId: string, path: string) =>
	`/${id(skillId)}/files/${path.split("/").map(encodeURIComponent).join("/")}`;

const fileQuery = (skillId: string, path: string) => `/${id(skillId)}/files?path=${id(path)}`;

async function importOwn(file: File): Promise<SkillRow> {
	// A zip does not go through `apiV3`, which sends JSON.
	const body = new FormData();
	body.append("file", file);
	const response = await fetch(`${base}/api/v3/skills/import`, { method: "POST", body });
	const answer = (await response.json().catch(() => null)) as unknown;
	if (!response.ok) {
		throw new ApiV3Error(response.status, answer as object | null, response.statusText);
	}
	return answer as SkillRow;
}

export const ownSkills = {
	async list(): Promise<{ user: SkillRow[]; deployment: SkillRow[] }> {
		const all = await said(apiV3All<SkillRow & { scope: string }>("/skills", 500));
		return {
			user: all.filter((skill) => skill.scope !== "deployment"),
			deployment: all.filter((skill) => skill.scope === "deployment"),
		};
	},
	get: (skillId: string) => call<SkillDetail>(`/${id(skillId)}`),
	create: (content: string) => call<SkillRow>("", { method: "POST", body: { content } }),
	update: (skillId: string, changes: { content?: string; enabled?: boolean }) =>
		call<SkillRow>(`/${id(skillId)}`, { method: "PATCH", body: changes }),
	remove: (skillId: string) => call(`/${id(skillId)}`, { method: "DELETE" }),
	file: (skillId: string, path: string) => call<{ content: string }>(fileQuery(skillId, path)),
	removeFile: (skillId: string, path: string) =>
		call<SkillRow>(fileQuery(skillId, path), { method: "DELETE" }),
	import: (file: File) => said(importOwn(file)),
};

export const deploymentSkills: typeof ownSkills & {
	restore: (skillId: string) => Promise<SkillRow>;
} = {
	async list() {
		const listed = await admin<{ user: SkillRow[]; admin: SkillRow[] }>("");
		return { user: listed.user, deployment: listed.admin };
	},
	get: (skillId) => admin<SkillDetail>(`/${id(skillId)}`),
	create: (content) => admin<SkillRow>("", json({ content, scope: "deployment" })),
	update: (skillId, changes) => admin<SkillRow>(`/${id(skillId)}`, json(changes, "PATCH")),
	remove: (skillId) => admin<void>(`/${id(skillId)}`, { method: "DELETE" }),
	file: (skillId, path) => admin<{ content: string }>(fileUrl(skillId, path)),
	removeFile: (skillId, path) => admin<SkillRow>(fileUrl(skillId, path), { method: "DELETE" }),
	import(file) {
		const body = new FormData();
		body.append("file", file);
		body.append("scope", "deployment");
		return admin<SkillRow>("", { method: "POST", body });
	},
	restore: (skillId) => admin<SkillRow>(`/${id(skillId)}/restore`, { method: "POST" }),
};
