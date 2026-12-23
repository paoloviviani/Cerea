import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, setMock, infoMock } = vi.hoisted(() => ({
	state: { stored: "" as string, managerOn: "true", admin: true },
	setMock: vi.fn(),
	infoMock: vi.fn(),
}));

vi.mock("#lib/server/admin.ts", () => ({
	requireAdmin: vi.fn(async () => {
		if (!state.admin) throw Object.assign(new Error("forbidden"), { status: 403 });
		return { email: "admin@example.org", isAdmin: true };
	}),
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: infoMock, warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#lib/server/config.ts", () => ({
	config: new Proxy(
		{},
		{
			get(_, key: string) {
				if (key === "set")
					return async (name: string, value: string) => {
						setMock(name, value);
						if (name === "CHAT_COMPACTION_PERCENT") state.stored = value;
					};
				if (key === "ENABLE_CONFIG_MANAGER") return state.managerOn;
				if (key === "CHAT_COMPACTION_PERCENT") return state.stored;
				return undefined;
			},
		}
	),
}));

import { GET, PATCH } from "./+server";

const get = () => ({ locals: { token: "t" } }) as unknown as Parameters<typeof GET>[0];
const patch = (body: unknown) =>
	({
		locals: { token: "t" },
		request: new Request("http://localhost/api/v2/admin/compaction", {
			method: "PATCH",
			body: JSON.stringify(body),
		}),
	}) as unknown as Parameters<typeof PATCH>[0];

beforeEach(() => {
	vi.clearAllMocks();
	state.stored = "";
	state.managerOn = "true";
	state.admin = true;
});

describe("the compaction percentage", () => {
	it("is 80 when nothing was ever set", async () => {
		expect(await (await GET(get())).json()).toEqual({
			percent: 80,
			min: 30,
			max: 90,
			configurable: true,
		});
	});

	it("is saved and logged", async () => {
		const body = await (await PATCH(patch({ percent: 55 }))).json();
		expect(body).toEqual({ percent: 55 });
		expect(setMock).toHaveBeenCalledWith("CHAT_COMPACTION_PERCENT", "55");
		expect(infoMock).toHaveBeenCalledWith(
			{ from: 80, to: 55, admin: "admin@example.org" },
			"compaction_percent_changed"
		);
	});

	it("refuses anything but a whole number from 30 to 90", async () => {
		for (const percent of [29, 91, 50.5, "50", undefined]) {
			await expect(PATCH(patch({ percent }))).rejects.toMatchObject({ status: 400 });
		}
		expect(setMock).not.toHaveBeenCalled();
	});

	it("is for administrators only", async () => {
		state.admin = false;
		await expect(GET(get())).rejects.toMatchObject({ status: 403 });
		await expect(PATCH(patch({ percent: 50 }))).rejects.toMatchObject({ status: 403 });
		expect(setMock).not.toHaveBeenCalled();
	});

	it("says so when configuration is environment-only", async () => {
		state.managerOn = "false";
		await expect(PATCH(patch({ percent: 50 }))).rejects.toMatchObject({ status: 409 });
		expect(setMock).not.toHaveBeenCalled();
	});
});
