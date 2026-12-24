/** The title model's admin route: admin only, validated against the catalogue. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, setMock } = vi.hoisted(() => ({
	state: {
		admin: true,
		saved: undefined as string | undefined,
		manager: "true",
		env: "",
		/** Whether the gateway has made "closed" public since the catalogue was last read. */
		opened: false,
	},
	setMock: vi.fn(),
}));

vi.mock("#lib/server/admin.ts", () => ({
	requireAdmin: vi.fn(async () => {
		if (!state.admin) throw Object.assign(new Error("forbidden"), { status: 403 });
		return { email: "admin@example.org", isAdmin: true };
	}),
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("#lib/server/config.ts", () => ({
	config: {
		getSaved: () => state.saved,
		get ENABLE_CONFIG_MANAGER() {
			return state.manager;
		},
		TASK_MODEL: "",
		get TITLE_MODEL() {
			return state.env;
		},
		set: async (k: string, v: string) => {
			setMock(k, v);
			state.saved = v;
		},
	},
}));
vi.mock("#lib/server/models.ts", () => {
	const catalogue = (closedIsPublic: boolean) => [
		{ id: "reasoner", name: "reasoner", displayName: "Reasoner", supportsReasoning: true },
		{ id: "plain", name: "plain", displayName: "Plain", supportsReasoning: false, isPublic: true },
		{ id: "closed", name: "closed", displayName: "Closed", isPublic: closedIsPublic },
	];
	let models = catalogue(false);
	return {
		get models() {
			return models;
		},
		ensureModelsFresh: async () => {
			models = catalogue(state.opened);
			return models;
		},
	};
});

import { GET, PUT } from "./+server";

const get = () => ({ locals: {} }) as unknown as Parameters<typeof GET>[0];
const put = (body: unknown) =>
	({
		locals: {},
		request: new Request("http://localhost/api/v2/admin/title-model", {
			method: "PUT",
			body: JSON.stringify(body),
		}),
	}) as unknown as Parameters<typeof PUT>[0];

beforeEach(() => {
	state.admin = true;
	state.saved = undefined;
	state.manager = "true";
	state.env = "";
	state.opened = false;
	setMock.mockClear();
});

describe("/api/v2/admin/title-model", () => {
	it("lists the public chat models, marking those that reason, with automatic as null", async () => {
		const body = await (await GET(get())).json();
		expect(body.model).toBeNull();
		expect(body.unused_model).toBeNull();
		expect(body.available_models).toEqual([
			{ id: "reasoner", name: "Reasoner", reasoning: true },
			{ id: "plain", name: "Plain", reasoning: false },
		]);
	});

	it("saves a catalogue model and reads it back", async () => {
		const body = await (await PUT(put({ model: "plain" }))).json();
		expect(setMock).toHaveBeenCalledWith("TITLE_MODEL", "plain");
		expect(body.model).toBe("plain");
	});

	it("saves null as automatic", async () => {
		state.saved = "plain";
		const body = await (await PUT(put({ model: null }))).json();
		expect(setMock).toHaveBeenCalledWith("TITLE_MODEL", "");
		expect(body.model).toBeNull();
	});

	it("refuses a model the catalogue does not list", async () => {
		await expect(PUT(put({ model: "nope" }))).rejects.toMatchObject({ status: 400 });
		expect(setMock).not.toHaveBeenCalled();
	});

	it("refuses a model that is not public", async () => {
		await expect(PUT(put({ model: "closed" }))).rejects.toMatchObject({
			status: 400,
			body: { message: "Closed is not a public model. Choose a public one for titles." },
		});
		expect(setMock).not.toHaveBeenCalled();
	});

	it("lists and accepts a model made public since the last read", async () => {
		state.opened = true;
		const listed = await (await GET(get())).json();
		expect(listed.available_models).toContainEqual({
			id: "closed",
			name: "Closed",
			reasoning: false,
		});
		const saved = await (await PUT(put({ model: "closed" }))).json();
		expect(setMock).toHaveBeenCalledWith("TITLE_MODEL", "closed");
		expect(saved.model).toBe("closed");
	});

	it("names a non-public model from an environment-only deployment as unused", async () => {
		state.manager = "false";
		state.env = "closed";
		const body = await (await GET(get())).json();
		expect(body).toMatchObject({ model: null, unused_model: "closed", configurable: false });
	});

	it.each(["closed", "gone"])(
		"shows Automatic and names an unused saved model: %s",
		async (ref) => {
			state.saved = ref;
			const body = await (await GET(get())).json();
			expect(body).toMatchObject({ model: null, unused_model: ref });
		}
	);

	it("refuses non-admins and an environment-only deployment", async () => {
		state.admin = false;
		await expect(GET(get())).rejects.toMatchObject({ status: 403 });
		state.admin = true;
		state.manager = "false";
		await expect(PUT(put({ model: "plain" }))).rejects.toMatchObject({ status: 409 });
	});
});
