import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetMeAnswer, meAnswer } from "./meAnswer.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	forgetMeAnswer();
});

describe("meAnswer", () => {
	it("asks once for all who need it", async () => {
		const asked = vi.fn(async () => Response.json({ features: { tableXlsx: true } }));
		vi.stubGlobal("fetch", asked);

		const [a, b] = await Promise.all([meAnswer(), meAnswer()]);

		expect(a).toBe(b);
		expect(await meAnswer()).toBe(a);
		expect(asked).toHaveBeenCalledOnce();
	});

	it("does not keep a failed answer", async () => {
		const answers = [new Response("", { status: 502 }), Response.json({ features: {} })];
		vi.stubGlobal("fetch", async () => answers.shift() as Response);

		await expect(meAnswer()).rejects.toThrow();

		expect(await meAnswer()).toEqual({ features: {} });
	});
});
