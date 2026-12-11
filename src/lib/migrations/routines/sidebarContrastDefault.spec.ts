import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "$lib/server/database";
import { checkAndRunMigrations } from "../migrations";
import {
	MIGRATION_SIDEBAR_CONTRAST_DEFAULT,
	sidebarContrastDefault,
} from "./sidebarContrastDefault";

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	await collections.settings.deleteMany({});
	await collections.migrationResults.deleteOne({ _id: MIGRATION_SIDEBAR_CONTRAST_DEFAULT });
});

async function settingsRow(over: Record<string, unknown>) {
	const _id = new ObjectId();
	await collections.settings.insertOne({
		_id,
		userId: new ObjectId(),
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	} as never);
	return _id;
}
const sidebarOf = async (id: ObjectId) =>
	((await collections.settings.findOne({ _id: id })) as { sidebar?: string } | null)?.sidebar;

describe("moving the old Flat default to Contrast", () => {
	it("changes rows stored with flat, and leaves contrast rows and rows without the field alone", async () => {
		const flat = await settingsRow({ sidebar: "flat" });
		const contrast = await settingsRow({ sidebar: "contrast" });
		const none = await settingsRow({});

		expect(await sidebarContrastDefault(collections)).toBe(1);

		expect(await sidebarOf(flat)).toBe("contrast");
		expect(await sidebarOf(contrast)).toBe("contrast");
		expect(await sidebarOf(none)).toBeUndefined();
	});

	it("runs once: a user who picks Flat afterwards keeps it through the next start", async () => {
		const id = await settingsRow({ sidebar: "flat" });
		await checkAndRunMigrations();
		expect(await sidebarOf(id)).toBe("contrast");

		// The user chooses Flat in Settings, then the server starts again.
		await collections.settings.updateOne({ _id: id }, { $set: { sidebar: "flat" } } as never);
		await checkAndRunMigrations();
		expect(await sidebarOf(id)).toBe("flat");
	});
});
