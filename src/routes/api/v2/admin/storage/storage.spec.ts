import { beforeEach, describe, expect, it, vi } from "vitest";

const { state } = vi.hoisted(() => ({
	state: { stored: "" as string, managerOn: "true", lastSummaryDays: -1 },
}));
const setMock = vi.hoisted(() => vi.fn());
const versions = vi.hoisted(() => ({ admin: undefined as number | undefined, env: 0 }));

vi.mock("#lib/server/admin.ts", () => ({
	requireAdmin: vi.fn(async () => ({ email: "admin@example.org", isAdmin: true })),
}));
vi.mock("#lib/server/config.ts", () => ({
	config: new Proxy(
		{
			set: async (key: string, value: string) => {
				setMock(key, value);
				if (key === "CHAT_FILE_RETENTION_DAYS") state.stored = value;
			},
		} as Record<string, unknown>,
		{
			get(target, key: string) {
				if (key === "set") return target.set;
				if (key === "ENABLE_CONFIG_MANAGER") return state.managerOn;
				if (key === "CHAT_FILE_RETENTION_DAYS") return state.stored;
				return undefined;
			},
		}
	),
}));
// The real deliverables module is imported below only for its constants and
// parser. It reaches for the database at import, and with `config` mocked here
// (no MONGODB_URL) that would start its own in-memory MongoDB, outside the
// suite's shared test database. Nothing in this spec touches a collection.
vi.mock("#lib/server/database.ts", () => ({ collections: {} }));
vi.mock("#lib/server/artifactVersions/prune.ts", () => ({ requestFullVersionSweep: vi.fn() }));
vi.mock("#lib/server/artifactVersions/settings.ts", () => ({
	MAX_ARTIFACT_VERSIONS_LIMIT: 1000,
	maxArtifactVersions: async () => versions.admin ?? versions.env,
	maxVersionsEnvDefault: () => versions.env,
	maxVersionsOverridden: async () => versions.admin !== undefined,
	setMaxArtifactVersions: async (value: number | null) => {
		versions.admin = value === null ? undefined : value;
	},
}));
vi.mock("#lib/server/execution/deliverables.ts", async () => {
	const actual = await vi.importActual<typeof import("#lib/server/execution/deliverables.ts")>(
		"#lib/server/execution/deliverables.ts"
	);
	return {
		DEFAULT_RETENTION_DAYS: actual.DEFAULT_RETENTION_DAYS,
		MAX_RETENTION_DAYS: actual.MAX_RETENTION_DAYS,
		fileRetentionDays: () => actual.parseRetentionDays(state.stored),
		deliverableStorageSummary: async (days: number) => {
			state.lastSummaryDays = days;
			return { files: 3, bytes: 3000, expiring: { files: days === 0 ? 0 : 1, bytes: 1000 } };
		},
	};
});

import { GET, PATCH } from "./+server";

const get = (query = "") =>
	({
		locals: { token: "t" },
		url: new URL(`http://localhost/api/v2/admin/storage${query}`),
	}) as unknown as Parameters<typeof GET>[0];
const patch = (body: unknown) =>
	({
		locals: { token: "t" },
		request: new Request("http://localhost/api/v2/admin/storage", {
			method: "PATCH",
			body: JSON.stringify(body),
		}),
	}) as unknown as Parameters<typeof PATCH>[0];

beforeEach(() => {
	vi.clearAllMocks();
	state.stored = "";
	state.managerOn = "true";
	state.lastSummaryDays = -1;
	versions.admin = undefined;
	versions.env = 0;
});

describe("admin storage", () => {
	it("reports the default 90 days, the store's size and what it would expire", async () => {
		const body = await (await GET(get())).json();
		expect(body).toMatchObject({
			retentionDays: 90,
			defaultDays: 90,
			configurable: true,
			files: 3,
			bytes: 3000,
			expiring: { files: 1 },
		});
		expect(state.lastSummaryDays).toBe(90);
	});

	it("previews another period without saving it", async () => {
		await GET(get("?days=7"));
		expect(state.lastSummaryDays).toBe(7);
		expect(setMock).not.toHaveBeenCalled();
	});

	it("refuses a preview that is not a whole number of days", async () => {
		await expect(GET(get("?days=-1"))).rejects.toMatchObject({ status: 400 });
	});

	it("saves a period, and 0 for never", async () => {
		expect((await (await PATCH(patch({ retentionDays: 30 }))).json()).retentionDays).toBe(30);
		expect(setMock).toHaveBeenCalledWith("CHAT_FILE_RETENTION_DAYS", "30");
		expect((await (await PATCH(patch({ retentionDays: 0 }))).json()).retentionDays).toBe(0);
	});

	it("refuses a value out of range or not a number", async () => {
		await expect(PATCH(patch({ retentionDays: 99999 }))).rejects.toMatchObject({ status: 400 });
		await expect(PATCH(patch({ retentionDays: "soon" }))).rejects.toMatchObject({ status: 400 });
		expect(setMock).not.toHaveBeenCalled();
	});

	it("says so when configuration lives in the environment only", async () => {
		state.managerOn = "false";
		await expect(PATCH(patch({ retentionDays: 10 }))).rejects.toMatchObject({ status: 409 });
		expect(setMock).not.toHaveBeenCalled();
	});

	it("reports the versions limit: unlimited by default, the environment's, then the administrator's", async () => {
		expect(await (await GET(get())).json()).toMatchObject({
			maxArtifactVersions: 0,
			maxArtifactVersionsOverridden: false,
		});
		versions.env = 5;
		expect(await (await GET(get())).json()).toMatchObject({
			maxArtifactVersions: 5,
			maxArtifactVersionsEnv: 5,
		});
		await PATCH(patch({ maxArtifactVersions: 2 }));
		expect(await (await GET(get())).json()).toMatchObject({
			maxArtifactVersions: 2,
			maxArtifactVersionsEnv: 5,
			maxArtifactVersionsOverridden: true,
		});
		await PATCH(patch({ maxArtifactVersions: null }));
		expect((await (await GET(get())).json()).maxArtifactVersions).toBe(5);
	});

	it("saves the versions limit without the config manager, and refuses a bad one", async () => {
		state.managerOn = "false";
		const res = await PATCH(patch({ maxArtifactVersions: 3 }));
		expect((await res.json()).maxArtifactVersions).toBe(3);
		expect(setMock).not.toHaveBeenCalled();
		await expect(PATCH(patch({ maxArtifactVersions: -1 }))).rejects.toMatchObject({ status: 400 });
		await expect(PATCH(patch({ maxArtifactVersions: 5000 }))).rejects.toMatchObject({
			status: 400,
		});
		await expect(PATCH(patch({}))).rejects.toMatchObject({ status: 400 });
	});
});
