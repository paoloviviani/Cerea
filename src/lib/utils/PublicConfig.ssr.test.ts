import { describe, expect, it, vi } from "vitest";
import { getConfigManager } from "./PublicConfig.svelte";

vi.mock("$app/state", () => ({ page: { url: new URL("http://localhost:3000/") } }));

describe("PUBLIC_APP_NAME", () => {
	it("falls back to Cerea when the deployment never set it", () => {
		expect(getConfigManager({} as never).PUBLIC_APP_NAME).toBe("Cerea");
		expect(getConfigManager({ PUBLIC_APP_NAME: "" } as never).PUBLIC_APP_NAME).toBe("Cerea");
	});
	it("keeps a configured name", () => {
		expect(getConfigManager({ PUBLIC_APP_NAME: "Acme Chat" } as never).PUBLIC_APP_NAME).toBe(
			"Acme Chat"
		);
	});
});
