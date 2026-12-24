import { describe, expect, it } from "vitest";
import {
	authorizationParams,
	challengesOnlyToolCalls,
	isEntra,
	isGoogle,
	parseScopes,
	requestedScopes,
	offlineAccessNeedsConsentPrompt,
	sendsResource,
	validateScopes,
} from "./providerQuirks";

// Recorded from https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1
// and Google's authorization-server metadata (abridged).
const GOOGLE = {
	issuer: "https://accounts.google.com/",
	authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
	tokenEndpoint: "https://oauth2.googleapis.com/token",
};
// From https://workiq.svc.cloud.microsoft/.well-known/oauth-protected-resource/mcp and Entra's metadata.
const ENTRA = {
	issuer: "https://login.microsoftonline.com/organizations/v2.0",
	authorizationEndpoint: "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize",
	tokenEndpoint: "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
};
const OTHER = {
	issuer: "https://auth.example.com",
	authorizationEndpoint: "https://auth.example.com/authorize",
	tokenEndpoint: "https://auth.example.com/token",
};

describe("provider quirks", () => {
	it("asks Google for offline access and consent, and nobody else", () => {
		expect(authorizationParams(GOOGLE)).toEqual({ access_type: "offline", prompt: "consent" });
		expect(authorizationParams(OTHER)).toEqual({});
	});

	it("recognises Google by host, not by substring", () => {
		expect(isGoogle("https://accounts.google.com/")).toBe(true);
		expect(isGoogle("https://accounts.google.com.evil.test/")).toBe(false);
		expect(isGoogle("not a url")).toBe(false);
		expect(isGoogle(undefined)).toBe(false);
	});

	it("recognises Entra ID and Google's MCP servers by host, not by substring", () => {
		expect(isEntra(ENTRA.issuer)).toBe(true);
		expect(isEntra("https://login.microsoftonline.com.evil.test/")).toBe(false);
		expect(isEntra(undefined)).toBe(false);
		expect(challengesOnlyToolCalls("https://gmailmcp.googleapis.com/mcp/v1")).toBe(true);
		expect(challengesOnlyToolCalls("https://googleapis.com.evil.test/mcp")).toBe(false);
		expect(challengesOnlyToolCalls("https://evilgoogleapis.com/mcp")).toBe(false);
	});

	it("leaves the resource indicator out for Google and Entra ID only", () => {
		expect(sendsResource(GOOGLE)).toBe(false);
		expect(sendsResource(ENTRA)).toBe(false);
		expect(sendsResource(OTHER)).toBe(true);
	});

	it("keeps the resource indicator on Entra ID's older endpoints, which need it", () => {
		expect(
			sendsResource({
				tokenEndpoint: "https://login.microsoftonline.com/organizations/oauth2/token",
			})
		).toBe(true);
	});

	it("does not ask for consent again at Entra ID", () => {
		expect(offlineAccessNeedsConsentPrompt(ENTRA)).toBe(false);
		expect(offlineAccessNeedsConsentPrompt(OTHER)).toBe(true);
	});

	it("requests the connector's scopes, else the advertised ones, else none", () => {
		const oauth = { scopesSupported: ["a", "b"] };
		expect(requestedScopes({ scopes: ["x"], oauth })).toEqual(["x"]);
		expect(requestedScopes({ scopes: [], oauth })).toEqual(["a", "b"]);
		expect(requestedScopes({ oauth })).toEqual(["a", "b"]);
		expect(requestedScopes({})).toBeUndefined();
	});

	it("parses and validates typed scopes", () => {
		expect(parseScopes(" a  b\nc,a ")).toEqual(["a", "b", "c"]);
		expect(validateScopes("")).toEqual({ scopes: [] });
		expect(validateScopes("https://www.googleapis.com/auth/gmail.readonly\nopenid")).toEqual({
			scopes: ["https://www.googleapis.com/auth/gmail.readonly", "openid"],
		});
		expect(validateScopes('bad"scope')).toHaveProperty("error");
		expect(validateScopes("x".repeat(513))).toHaveProperty("error");
		expect(validateScopes(Array.from({ length: 101 }, (_, i) => `s${i}`).join(" "))).toHaveProperty(
			"error"
		);
	});
});
