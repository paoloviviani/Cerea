import { describe, expect, it } from "vitest";
import { ApiV3Error } from "./apiV3.ts";
import { errorSentence } from "./apiV3Sentence.ts";

const refusal = (status: number, code: string | undefined) =>
	new ApiV3Error(status, code ? { code, detail: "From the server." } : null, "Bad Gateway");

describe("errorSentence", () => {
	it.each([
		[503, "gateway_unavailable"],
		[500, "internal"],
		[502, undefined],
	])("words %i %s itself, with the status", (status, code) => {
		expect(errorSentence(refusal(status, code), "Failed.")).toBe(
			`Something went wrong (${status}). Try again.`
		);
		expect(errorSentence(refusal(status, code), "Failed.", (s) => `Status ${s}`)).toBe(
			`Status ${status}`
		);
	});

	it("says to sign in again for a lost sign-in, whatever the screen says otherwise", () => {
		expect(errorSentence(refusal(401, "unauthenticated"), "Failed.", () => "Failed.")).toBe(
			"You are signed out. Sign in again."
		);
	});

	it.each([
		[409, "conflict"],
		[403, "forbidden"],
		[503, "unavailable"],
		[418, "a_code_added_later"],
	])("keeps the server's sentence for %i %s", (status, code) => {
		expect(errorSentence(refusal(status, code), "Failed.")).toBe("From the server.");
	});

	it("never shows the sentence written for an app's author about the contract", () => {
		const err = new ApiV3Error(
			400,
			{ code: "invalid_request", detail: "The request does not match the contract." },
			"Bad Request"
		);
		expect(errorSentence(err, "Failed.")).toBe("This could not be saved. Check what you entered.");
	});

	it("keeps another error's message, and has a fallback for what is no error", () => {
		expect(errorSentence(new Error("Offline."), "Failed.")).toBe("Offline.");
		expect(errorSentence("nothing", "Failed.")).toBe("Failed.");
	});
});
