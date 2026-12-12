import { describe, expect, it } from "vitest";
import {
	ACCENTS,
	BACKGROUNDS,
	NEUTRALS,
	SIDEBARS,
	applyPalette,
	paletteAttributes,
	parseAccent,
	parseBackground,
	parseNeutral,
	parseSidebar,
} from "./palettes";

describe("palette values", () => {
	it("offers the six accents and three tones, blue and warm (the defaults) first", () => {
		expect([...ACCENTS]).toEqual(["blue", "violet", "teal", "green", "rose", "orange"]);
		expect([...NEUTRALS]).toEqual(["warm", "neutral", "cool"]);
	});

	it("parses only the fixed lists", () => {
		expect(parseAccent("teal")).toBe("teal");
		expect(parseNeutral("warm")).toBe("warm");
		for (const bad of ["Teal", "red", "", null, undefined, 3, {}, "teal ", "__proto__"]) {
			expect(parseAccent(bad)).toBeUndefined();
			expect(parseNeutral(bad)).toBeUndefined();
		}
		// Each list's values are not the other's.
		expect(parseAccent("cool")).toBeUndefined();
		expect(parseNeutral("teal")).toBeUndefined();
	});
});

describe("old tone ids", () => {
	it("read as the tone that replaced them", () => {
		expect(parseNeutral("gray")).toBe("neutral");
		expect(parseNeutral("slate")).toBe("cool");
		expect(parseNeutral("stone")).toBe("warm");
		expect(parseNeutral("constructor")).toBeUndefined();
		expect(paletteAttributes({ neutral: "slate" })).toBe('data-neutral="cool"');
		expect(paletteAttributes({ neutral: "stone" })).toBe("");
		// Warm is the default (no attribute); a stored Neutral is the pure greys and keeps its attribute.
		expect(paletteAttributes({ neutral: "neutral" })).toBe('data-neutral="neutral"');
	});
});

describe("paletteAttributes", () => {
	it("is empty for the defaults, absent and unknown values", () => {
		expect(paletteAttributes({})).toBe("");
		expect(paletteAttributes({ accent: "blue", neutral: "warm" })).toBe("");
		expect(paletteAttributes({ accent: "chartreuse", neutral: 7 })).toBe("");
	});

	it("emits just the attributes that differ", () => {
		expect(paletteAttributes({ accent: "teal" })).toBe('data-accent="teal"');
		expect(paletteAttributes({ neutral: "cool" })).toBe('data-neutral="cool"');
		expect(paletteAttributes({ accent: "violet", neutral: "neutral" })).toBe(
			'data-accent="violet" data-neutral="neutral"'
		);
	});

	it("can only ever emit a value from the fixed lists, so it cannot inject markup", () => {
		expect(paletteAttributes({ accent: 'teal" onload="x' })).toBe("");
	});
});

describe("applyPalette", () => {
	const element = () => {
		const attrs = new Map<string, string>();
		return {
			attrs,
			setAttribute: (k: string, v: string) => void attrs.set(k, v),
			removeAttribute: (k: string) => void attrs.delete(k),
		};
	};

	it("sets, changes and removes the attributes, treating the defaults as none", () => {
		const el = element();
		applyPalette(el as unknown as HTMLElement, { accent: "teal", neutral: "neutral" });
		expect([...el.attrs]).toEqual([
			["data-accent", "teal"],
			["data-neutral", "neutral"],
		]);
		applyPalette(el as unknown as HTMLElement, { accent: "rose", neutral: "warm" });
		expect([...el.attrs]).toEqual([["data-accent", "rose"]]);
		applyPalette(el as unknown as HTMLElement, { accent: "blue" });
		expect(el.attrs.size).toBe(0);
	});
});

describe("sidebar and background", () => {
	it("accepts only the listed values, so an unknown one is not chosen", () => {
		expect([...SIDEBARS]).toEqual(["flat", "contrast"]);
		expect([...BACKGROUNDS]).toEqual(["none", "glow", "bold"]);
		for (const v of SIDEBARS) expect(parseSidebar(v)).toBe(v);
		for (const v of BACKGROUNDS) expect(parseBackground(v)).toBe(v);
		for (const bad of ["stripes", "", null, undefined, 3, "Dots", "dots"]) {
			expect(parseSidebar(bad)).toBeUndefined();
			expect(parseBackground(bad)).toBeUndefined();
		}
	});

	it("emits attributes only for non-defaults; old settings without the fields emit none", () => {
		expect(paletteAttributes({ accent: "teal", neutral: "neutral" })).toBe(
			'data-accent="teal" data-neutral="neutral"'
		);
		// Contrast is the default now, so it is the flat choice that is written down.
		expect(paletteAttributes({ sidebar: "contrast", background: "none" })).toBe("");
		expect(paletteAttributes({ sidebar: "flat" })).toBe('data-sidebar="flat"');
		expect(paletteAttributes({ accent: "rose", sidebar: "flat", background: "bold" })).toBe(
			'data-accent="rose" data-sidebar="flat" data-background="bold"'
		);
		expect(paletteAttributes({ sidebar: 'flat" onload="x', background: "plaid" })).toBe("");
	});

	it("applies and removes them live", () => {
		const attrs = new Map<string, string>();
		const el = {
			setAttribute: (k: string, v: string) => void attrs.set(k, v),
			removeAttribute: (k: string) => void attrs.delete(k),
		} as unknown as HTMLElement;
		applyPalette(el, { sidebar: "flat", background: "glow" });
		expect([...attrs]).toEqual([
			["data-sidebar", "flat"],
			["data-background", "glow"],
		]);
		applyPalette(el, { sidebar: "contrast", background: "bogus" });
		expect(attrs.size).toBe(0);
	});
	it("reads the old test-build name mesh as glow", () => {
		expect(parseBackground("mesh")).toBe("glow");
	});
});
