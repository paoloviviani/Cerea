import { describe, expect, it } from "vitest";
import { allowsModel, filterModels } from "./modelPolicy";

const open = { policy: { allowFreeModels: true } } as never;
const gatewayOnly = { policy: { allowFreeModels: false } } as never;
const CUSTOM = "custom:0123456789abcdef01234567";

describe("the /code panel and custom models", () => {
	it("never drives a machine onto a custom model, even one that allows free models", () => {
		expect(allowsModel(open, { id: CUSTOM })).toBe(false);
		expect(allowsModel(gatewayOnly, { id: CUSTOM })).toBe(false);
	});

	it("hides them from a listing and counts them as hidden", () => {
		const listed = [{ id: "pystino/a" }, { id: CUSTOM }, { id: "opencode/free" }];
		expect(filterModels(open, listed)).toEqual({
			models: [{ id: "pystino/a" }, { id: "opencode/free" }],
			hidden: 1,
		});
	});

	it("leaves ordinary models as they were", () => {
		expect(allowsModel(open, { id: "opencode/free" })).toBe(true);
		expect(allowsModel(gatewayOnly, { id: "opencode/free" })).toBe(false);
		expect(allowsModel(gatewayOnly, { id: "pystino/a" })).toBe(true);
	});

	it("takes a model stamped with the gateway provider, whatever its id", () => {
		// Mistral Vibe's ids are bare aliases; galopin stamps them pystino.
		expect(allowsModel(gatewayOnly, { id: "Inkling-2-Mini", providerId: "pystino" })).toBe(true);
		expect(filterModels(gatewayOnly, [{ id: "Inkling-2-Mini", providerId: "pystino" }])).toEqual({
			models: [{ id: "Inkling-2-Mini", providerId: "pystino" }],
			hidden: 0,
		});
	});

	it("hides a bare-id model from another provider unless free models are allowed", () => {
		const listed = [
			{ id: "Inkling-2-Mini", providerId: "pystino" },
			{ id: "free/x", providerId: "opencode" },
		];
		expect(filterModels(gatewayOnly, listed)).toEqual({
			models: [{ id: "Inkling-2-Mini", providerId: "pystino" }],
			hidden: 1,
		});
		expect(allowsModel(gatewayOnly, { id: "free/x", providerId: "opencode" })).toBe(false);
		expect(allowsModel(open, { id: "free/x", providerId: "opencode" })).toBe(true);
	});

	it("still refuses a custom model even when the provider is the gateway", () => {
		expect(allowsModel(gatewayOnly, { id: CUSTOM, providerId: "pystino" })).toBe(false);
	});
});
