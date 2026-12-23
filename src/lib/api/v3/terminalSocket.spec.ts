import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BIN_TERM_INPUT, decodeBinaryFrame } from "#lib/types/machineProtocol.ts";
import { terminalClientMessage, terminalServerMessage } from "./terminalSocket.ts";

const page = readFileSync("docs/dev/public-api-terminals.md", "utf8");
const examples = (kind: string) =>
	[...page.matchAll(new RegExp("```" + kind + "\\n([\\s\\S]*?)```", "g"))].map((m) => m[1]);

describe("the examples of docs/dev/public-api-terminals.md", () => {
	it("are what an app may send", () => {
		const sent = examples("json client");
		expect(sent.length).toBeGreaterThan(0);
		for (const text of sent) {
			const value = JSON.parse(text);
			expect(terminalClientMessage.parse(value)).toEqual(value);
		}
	});

	it("are what the server may send, one for every kind", () => {
		const sent = examples("json server").map((text) => JSON.parse(text));
		for (const value of sent) expect(terminalServerMessage.parse(value)).toEqual(value);
		expect(sent.map((v) => v.t).sort()).toEqual(
			terminalServerMessage.options.map((o) => o.shape.t.value).sort()
		);
	});

	it("show a binary frame as it is read", () => {
		const [hex] = examples("hex");
		const frame = decodeBinaryFrame(Buffer.from(hex.replace(/\s/g, ""), "hex"));
		expect(frame).toMatchObject({ kind: BIN_TERM_INPUT, channel: "b", offset: 0 });
		expect(frame?.payload.toString()).toBe("ls\n");
	});

	it("keeps a resize whose claim is not a boolean, without the claim", () => {
		const parsed = terminalClientMessage.parse({ t: "resize", cols: 80, rows: 24, claim: "yes" });
		expect(parsed.claim).toBeUndefined();
		expect(terminalClientMessage.safeParse({ t: "resize", cols: 0, rows: 24 }).success).toBe(false);
	});
});
