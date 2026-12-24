/** What the `/api/v3/memories` and `/api/v3/skills` routes share. */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { isKeyOfUser } from "#lib/server/identity/personKey.ts";
import { memoryEnabled } from "#lib/server/memoryEnabled.ts";
import {
	listMemories,
	MemoryFullError,
	MemoryValidationError,
	memoryView,
} from "#lib/server/memory/service.ts";
import {
	SkillNameTakenError,
	SkillValidationError,
	skillView,
} from "#lib/server/skills/service.ts";
import { fitMemoriesToBudget } from "#lib/utils/memoryBudget.ts";
import type { Memory } from "#lib/types/Memory.ts";
import type { Skill } from "#lib/types/Skill.ts";
import type { User } from "#lib/types/User.ts";
import { ApiProblem } from "./problem.ts";
import { isWebSession } from "./serialize/web.ts";

/** Both belong to a user, never to a session without one. */
export function userOf(locals: App.Locals): User {
	if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	return locals.user;
}

export function requireMemory(): void {
	if (!memoryEnabled()) throw new ApiProblem("not_found", "Memory is not turned on here.");
}

export function memoryId(id: string): ObjectId {
	if (!ObjectId.isValid(id)) throw new ApiProblem("not_found", "No such memory.");
	return new ObjectId(id);
}

/** The list oldest first, each saying whether it still fits what the model is sent. */
export async function memoriesOf(userId: User["_id"]) {
	const rows = await listMemories(userId);
	const sent = new Set(fitMemoriesToBudget(rows.map((row) => row.text)).included);
	return rows.map((row, index) => ({ ...memoryView(row), inPrompt: sent.has(index) }));
}

export async function toMemory(userId: User["_id"], memory: Memory) {
	const found = (await memoriesOf(userId)).find((item) => item.id === memory._id.toString());
	return found ?? { ...memoryView(memory), inPrompt: true };
}

export async function memoryWrite<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (err) {
		if (err instanceof MemoryFullError) throw new ApiProblem("limit_reached", err.message);
		if (err instanceof MemoryValidationError) {
			const code = err.message === "No such memory." ? "not_found" : "invalid_request";
			throw new ApiProblem(code, err.message);
		}
		throw err;
	}
}

export function toSkill(skill: Skill) {
	return { ...skillView(skill), scope: skill.scope ?? "user" };
}

/** A deployment skill, which everybody may read, or one of the user's own; else a 404. */
export async function readableSkill(user: User, id: string): Promise<Skill> {
	const skill = ObjectId.isValid(id)
		? await collections.skills.findOne({ _id: new ObjectId(id) })
		: null;
	if (!skill || (skill.scope !== "deployment" && !isKeyOfUser(skill.userId, user))) {
		throw new ApiProblem("not_found", "No such skill.");
	}
	return skill;
}

/** One the user may change: their own. Administrators change deployment skills elsewhere. */
export async function ownSkill(user: User, id: string): Promise<Skill> {
	const skill = await readableSkill(user, id);
	if (skill.scope === "deployment") {
		throw new ApiProblem("forbidden", "Only an administrator changes this skill.");
	}
	return skill;
}

export function skillFile(skill: Skill, path: string) {
	const file = skill.files?.find((entry) => entry.path === path);
	if (!file) throw new ApiProblem("not_found", "No such file.");
	return file;
}

/** A parser's own words stay out of an app's answer; the web interface shows them. */
const PARSER_REASONS = ["frontmatter is not valid YAML", "not a valid zip archive"];

export async function skillWrite<T>(locals: App.Locals, work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (err) {
		if (err instanceof SkillNameTakenError) throw new ApiProblem("conflict", err.message);
		// Two writes of one name at once both find it free; the unique index refuses the second.
		if ((err as { code?: number }).code === 11000) {
			throw new ApiProblem("conflict", "You already have a skill with this name.");
		}
		if (err instanceof SkillValidationError) {
			if (err.message === "skill not found") {
				throw new ApiProblem("not_found", "No such skill.");
			}
			const parsed = isWebSession(locals)
				? undefined
				: PARSER_REASONS.find((reason) => err.message.startsWith(reason));
			throw new ApiProblem("invalid_request", parsed ?? err.message);
		}
		throw err;
	}
}
