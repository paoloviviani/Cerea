/**
 * Every route file under `v1/` is served through `codeRoute`, so a raw handler cannot skip
 * `requireCodeAgents` (the sign-in and the panel's switches). `codeRoute` brands what it returns;
 * a method export that is not branded, or a `fallback` that is not `codeFallback`, fails here.
 */
import { describe, expect, it } from "vitest";
import { codeFallback, isCodeRoute } from "#lib/server/code/panel/route.ts";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];

const modules = import.meta.glob("../v1/**/+server.ts", { eager: true }) as Record<
	string,
	Record<string, unknown>
>;

describe("the code panel's route files", () => {
	it("finds the route files", () => {
		expect(Object.keys(modules).length).toBeGreaterThan(50);
	});

	for (const [file, mod] of Object.entries(modules)) {
		it(`${file.replace("../", "")} exports only codeRoute handlers and codeFallback`, () => {
			const methods = Object.keys(mod).filter((name) => METHODS.includes(name));
			expect(methods.length).toBeGreaterThan(0);
			for (const method of methods) expect(isCodeRoute(mod[method]), method).toBe(true);
			expect(mod.fallback).toBe(codeFallback);
			const others = Object.keys(mod).filter((name) => !METHODS.includes(name));
			expect(others).toEqual(["fallback"]);
		});
	}
});
