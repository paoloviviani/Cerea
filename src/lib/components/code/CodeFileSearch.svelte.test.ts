import CodeFileSearch from "./CodeFileSearch.svelte";
import { render } from "vitest-browser-svelte";
import { userEvent } from "@vitest/browser/context";
import { describe, it, expect, vi, beforeEach } from "vitest";

const api = vi.hoisted(() => ({ find: vi.fn(), grep: vi.fn() }));
vi.mock("$lib/codeApi", () => ({
	findWorkspaceFiles: api.find,
	grepWorkspaceFiles: api.grep,
}));

function mount(over: Partial<{ supported: boolean; mode: "files" | "text" }> = {}) {
	const onopen = vi.fn();
	const onclose = vi.fn();
	const screen = render(CodeFileSearch, {
		deviceId: "d",
		workspaceId: "ws",
		mode: over.mode ?? "files",
		supported: over.supported ?? true,
		onopen,
		onclose,
	});
	return { screen, onopen, onclose };
}

beforeEach(() => {
	api.find.mockReset();
	api.grep.mockReset();
});

describe("quick open (Go to file)", () => {
	it("finds files as you type, and Enter opens the highlighted one", async () => {
		api.find.mockResolvedValue({ paths: ["src/app.ts", "src/lib/apple.ts"], truncated: false });
		const { screen, onopen } = mount();
		await screen.getByTestId("search-input").fill("app");
		await expect.element(screen.getByText("apple.ts")).toBeVisible();
		expect(api.find).toHaveBeenCalledWith("d", "ws", "app", expect.any(AbortSignal));
		await userEvent.keyboard("{ArrowDown}{Enter}");
		expect(onopen).toHaveBeenCalledWith("src/lib/apple.ts");
	});

	it("opens a file on click, says when nothing matches, and Escape closes", async () => {
		api.find.mockResolvedValueOnce({ paths: ["README.md"], truncated: true });
		const { screen, onopen, onclose } = mount();
		await screen.getByTestId("search-input").fill("read");
		await screen.getByTestId("search-file").click();
		expect(onopen).toHaveBeenCalledWith("README.md");
		await expect.element(screen.getByTestId("search-truncated")).toBeVisible();

		api.find.mockResolvedValueOnce({ paths: [], truncated: false });
		await screen.getByTestId("search-input").fill("zzz");
		await expect.element(screen.getByTestId("search-none")).toHaveTextContent("No file matches.");
		await userEvent.keyboard("{Escape}");
		expect(onclose).toHaveBeenCalled();
	});

	it("says what failed instead of showing an empty list", async () => {
		api.find.mockRejectedValue(new Error("The machine is offline."));
		const { screen } = mount();
		await screen.getByTestId("search-input").fill("x");
		await expect
			.element(screen.getByRole("alert"))
			.toHaveTextContent("Could not search. The machine is offline.");
	});
});

describe("search in files", () => {
	const result = {
		matches: [
			{ path: "src/a.ts", line: 3, column: 7, text: "const needle = 1;" },
			{ path: "src/a.ts", line: 9, column: 1, text: "needle()" },
			{ path: "b.md", line: 1, column: 3, text: "a needle" },
		],
		truncated: false,
		engine: "git",
	};

	it("groups hits by file with a count, and a click opens the file at the line", async () => {
		api.grep.mockResolvedValue(result);
		const { screen, onopen } = mount({ mode: "text" });
		await screen.getByTestId("search-input").fill("needle");
		await expect.element(screen.getByTestId("search-group").first()).toBeVisible();
		const groups = screen.getByTestId("search-group");
		await expect.element(groups.first()).toHaveTextContent("a.ts");
		await expect.element(groups.first()).toHaveTextContent("2");
		await expect.element(groups.nth(1)).toHaveTextContent("b.md");
		// The match itself is marked.
		expect(screen.baseElement.querySelector("mark")?.textContent).toBe("needle");
		await screen.getByTestId("search-hit").nth(1).click();
		expect(onopen).toHaveBeenCalledWith("src/a.ts", 9);
	});

	it("sends the case, pattern and glob choices", async () => {
		api.grep.mockResolvedValue({ matches: [], truncated: false, engine: "walk" });
		const { screen } = mount({ mode: "text" });
		await screen.getByTestId("search-input").fill("a.b");
		await screen.getByTestId("search-case").click();
		await screen.getByTestId("search-regex").click();
		await screen.getByTestId("search-glob").fill("*.ts");
		await expect
			.poll(() => api.grep.mock.calls.at(-1)?.[3], { timeout: 3000 })
			.toEqual({ regex: true, caseSensitive: true, glob: "*.ts" });
		expect(api.grep.mock.calls.at(-1)?.[2]).toBe("a.b");
		await expect.element(screen.getByTestId("search-none")).toHaveTextContent("No text matches.");
	});

	it("switches between the two modes", async () => {
		api.find.mockResolvedValue({ paths: ["x.ts"], truncated: false });
		api.grep.mockResolvedValue(result);
		const { screen } = mount();
		await screen.getByTestId("search-input").fill("needle");
		await expect.element(screen.getByTestId("search-file")).toBeVisible();
		await screen.getByTestId("search-tab-text").click();
		await expect.element(screen.getByTestId("search-group").first()).toBeVisible();
		expect(api.grep).toHaveBeenCalled();
	});
});

describe("a galopin without fileSearch", () => {
	it("says to update it and offers no input", async () => {
		const { screen } = mount({ supported: false });
		await expect
			.element(screen.getByTestId("search-unsupported"))
			.toHaveTextContent("Update galopin on this computer to search.");
		expect(screen.baseElement.querySelector('[data-testid="search-input"]')).toBeNull();
		expect(api.find).not.toHaveBeenCalled();
	});
});
