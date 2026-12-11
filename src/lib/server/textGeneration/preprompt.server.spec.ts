import { describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({
	current: { kind: "server", enabled: true, promptEngine: "in the person's browser (Pyodide)" } as {
		kind: string;
		enabled: boolean;
		promptEngine: string;
	},
}));
vi.mock("$lib/server/codeExecution/backend", () => ({ executionBackend: () => backend.current }));

import { resolvePreprompt } from "./preprompt";

/** #593: the system prompt must not send the model to micropip for the server sandbox's execute_code. */
describe("resolvePreprompt per execution engine", () => {
	it("server engine states the preinstalled-packages rule", () => {
		backend.current = { kind: "server", enabled: true, promptEngine: "in the person's browser" };
		const prompt = resolvePreprompt({ conversationPreprompt: "x" });
		expect(prompt).toContain("Nothing can be installed there (no micropip, no pip, no network)");
		expect(prompt).not.toContain("Install before importing: ");
	});

	it("browser engine keeps the micropip instruction", () => {
		backend.current = { kind: "browser", enabled: true, promptEngine: "in the person's browser" };
		const prompt = resolvePreprompt({ conversationPreprompt: "x" });
		expect(prompt).toContain("Install before importing");
		expect(prompt).not.toContain("Nothing can be installed there");
	});
});
