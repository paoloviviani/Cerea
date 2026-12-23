import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import ChatMessage from "./ChatMessage.svelte";
import TurnInfo from "./TurnInfo.svelte";
import type { Message } from "#lib/types/Message.ts";
import type { TurnStats } from "#lib/types/TurnStats.ts";

const STATS: TurnStats = {
	model: "Test model",
	inputTokens: 1200,
	outputTokens: 340,
	reasoningTokens: 50,
	firstTokenMs: 420,
	tokensPerSecond: 61.5,
	cost: "0.0042 USD",
	at: new Date("2026-11-08T10:00:00Z").getTime(),
};

const REDACTION = {
	applied: true,
	blocked: false,
	entities: [
		{
			type: "PERSON",
			count: 2,
			mode: "restore",
			rule: { name: "Cloud providers", owner: "admin" as const },
			sources: ["user"],
		},
	],
};

const msg = (stats?: TurnStats): Message => ({
	id: "11111111-1111-4111-8111-111111111111",
	from: "assistant",
	content: "Answer",
	stats,
});

describe("the info dot", () => {
	it("is neutral for a plain turn and for one with no stats at all", async () => {
		for (const stats of [STATS, undefined]) {
			const screen = await renderWithApp(TurnInfo, { message: msg(stats) });
			const dot = screen.getByTestId("turn-info-dot");
			await expect.element(dot).toHaveAttribute("data-state", "neutral");
			await expect.element(dot).toHaveAttribute("aria-label", "Turn details");
			await screen.unmount();
		}
	});

	it("shares the copy and retry buttons' box and icon size", async () => {
		const screen = await renderWithApp(TurnInfo, { message: msg(STATS) });
		const dot = screen.getByTestId("turn-info-dot");
		await expect.element(dot).toHaveClass(/size-6/);
		await expect.element(dot).toHaveClass(/inline-flex/);
		expect(dot.element().querySelector("svg")?.getAttribute("class")).toContain("size-3.5");
	});

	it("is yellow, and says so, when values were hidden", async () => {
		const screen = await renderWithApp(TurnInfo, {
			message: msg({ ...STATS, redaction: REDACTION }),
		});
		const dot = screen.getByTestId("turn-info-dot");
		await expect.element(dot).toHaveAttribute("data-state", "applied");
		await expect
			.element(dot)
			.toHaveAttribute("aria-label", "Turn details: values were hidden from the model");
		await expect.element(dot.getByTestId("turn-info-glyph")).toHaveClass(/bg-yellow/);
		await dot.click();
		await expect.element(screen.getByTestId("turn-info-state")).toMatchTextContent("Values hidden");
	});

	it("is red, and says so, when the request was refused", async () => {
		const screen = await renderWithApp(TurnInfo, {
			message: msg({ ...STATS, redaction: { ...REDACTION, blocked: true } }),
		});
		const dot = screen.getByTestId("turn-info-dot");
		await expect.element(dot).toHaveAttribute("data-state", "blocked");
		await expect
			.element(dot)
			.toHaveAttribute("aria-label", "Turn details: the request was refused");
		await expect.element(dot.getByTestId("turn-info-glyph")).toHaveClass(/bg-red/);
		await dot.click();
		await expect
			.element(screen.getByTestId("turn-info-state"))
			.toMatchTextContent("Request refused");
	});
});

describe("the overlay", () => {
	it("lists the numbers, with a dash for every gap", async () => {
		const screen = await renderWithApp(TurnInfo, { message: msg(STATS) });
		await screen.getByTestId("turn-info-dot").click();
		const panel = screen.getByTestId("turn-info-panel");
		await expect.element(panel).toMatchTextContent("Test model");
		await expect.element(panel).toMatchTextContent("1,200");
		await expect.element(panel).toMatchTextContent("340");
		await expect.element(panel).toMatchTextContent("Reasoning tokens");
		await expect.element(panel).toMatchTextContent("420 ms");
		await expect.element(panel).toMatchTextContent("61.5 tokens/s");
		await expect.element(panel).toMatchTextContent("0.0042 USD");
		await expect.element(screen.getByTestId("turn-info-redaction")).not.toBeInTheDocument();
	});

	it("shows dashes, not an error, for a turn with no stats", async () => {
		const screen = await renderWithApp(TurnInfo, { message: msg(undefined) });
		await screen.getByTestId("turn-info-dot").click();
		const panel = screen.getByTestId("turn-info-panel");
		await expect.element(panel).toMatchTextContent("Time to first token");
		expect(panel.element().textContent).toContain("—");
		await expect.element(screen.getByTestId("turn-info-model")).toMatchTextContent("—");
	});

	it("shows dashes for fields the database gave back as null", async () => {
		const nulls = { firstTokenMs: null, tokensPerSecond: null, inputTokens: null, cost: null };
		const screen = await renderWithApp(TurnInfo, { message: msg(nulls as unknown as TurnStats) });
		await screen.getByTestId("turn-info-dot").click();
		const text = screen.getByTestId("turn-info-panel").element().textContent ?? "";
		expect(text).not.toContain("null");
		expect(text).not.toContain("NaN");
	});

	it("summarises the redaction, with mode and source, and no values by default", async () => {
		const screen = await renderWithApp(TurnInfo, {
			message: msg({ ...STATS, redaction: REDACTION }),
		});
		await screen.getByTestId("turn-info-dot").click();
		await expect
			.element(screen.getByTestId("turn-info-summary"))
			.toMatchTextContent("Hidden from the model: 2 names (admin rule “Cloud providers”).");
		const section = screen.getByTestId("turn-info-redaction");
		await expect.element(section).toMatchTextContent("restored in the answer");
		await expect.element(section).toMatchTextContent("from your message");
		await expect.element(screen.getByTestId("turn-info-values")).not.toBeInTheDocument();
	});

	it("lists the values as text when they are present, never as markup", async () => {
		const screen = await renderWithApp(TurnInfo, {
			message: msg({
				...STATS,
				redaction: {
					...REDACTION,
					values: [{ type: "PERSON", original: "<b>Mario</b> <img src=x onerror=alert(1)>" }],
				},
			}),
		});
		await screen.getByTestId("turn-info-dot").click();
		const list = screen.getByTestId("turn-info-values");
		await expect
			.element(list)
			.toMatchTextContent("<b>Mario</b> <img src=x onerror=alert(1)> → name");
		expect(list.element().querySelector("b, img")).toBeNull();
	});

	it("says nothing was hidden when redaction ran and hid nothing", async () => {
		const screen = await renderWithApp(TurnInfo, {
			message: msg({ ...STATS, redaction: { applied: false, blocked: false, entities: [] } }),
		});
		const dot = screen.getByTestId("turn-info-dot");
		await expect.element(dot).toHaveAttribute("data-state", "neutral");
		await dot.click();
		await expect
			.element(screen.getByTestId("turn-info-redaction"))
			.toMatchTextContent("Nothing was hidden in this turn.");
	});

	it("links to the console's redactions page only where there is a console", async () => {
		const withStats = msg({ ...STATS, redaction: REDACTION });
		const without = await renderWithApp(TurnInfo, { message: withStats });
		await without.getByTestId("turn-info-dot").click();
		await expect.element(without.getByTestId("turn-info-console-link")).not.toBeInTheDocument();
		await without.unmount();

		const withConsole = await renderWithApp(
			TurnInfo,
			{ message: withStats },
			{ page: { data: { consoleEnabled: true } } }
		);
		await withConsole.getByTestId("turn-info-dot").click();
		const link = withConsole.getByTestId("turn-info-console-link");
		await expect.element(link).toHaveAttribute("href", "/console/redactions");
		await expect.element(link).toMatchTextContent("See all redactions");
	});

	it("closes on Escape", async () => {
		const screen = await renderWithApp(TurnInfo, { message: msg(STATS) });
		await screen.getByTestId("turn-info-dot").click();
		await expect.element(screen.getByTestId("turn-info-panel")).toBeInTheDocument();
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		await expect.element(screen.getByTestId("turn-info-panel")).not.toBeInTheDocument();
	});
});

describe("cached input tokens", () => {
	it("shows the new part and the cached part when the turn had cached tokens", async () => {
		const screen = await renderWithApp(TurnInfo, {
			message: msg({ ...STATS, inputTokens: 1_086_725, cachedInputTokens: 1_012_000 }),
		});
		await screen.getByTestId("turn-info-dot").click();
		await expect
			.element(screen.getByTestId("turn-info-input"))
			.toMatchTextContent("74,725 new + 1,012,000 cached");
	});

	it("shows the plain total for an old message with no cached figure", async () => {
		const screen = await renderWithApp(TurnInfo, { message: msg(STATS) });
		await screen.getByTestId("turn-info-dot").click();
		await expect.element(screen.getByTestId("turn-info-input")).toMatchTextContent("1,200");
	});
});

describe("the helpers' share", () => {
	const WITH_HELPERS: TurnStats = {
		...STATS,
		inputTokens: 42_400,
		outputTokens: 3_440,
		subAgentCalls: 3,
		subAgentInputTokens: 41_200,
		subAgentOutputTokens: 3_100,
	};

	it("shows the totals and a breakdown line when a helper made calls", async () => {
		const screen = await renderWithApp(TurnInfo, { message: msg(WITH_HELPERS) });
		await screen.getByTestId("turn-info-dot").click();
		const panel = screen.getByTestId("turn-info-panel");
		await expect.element(panel).toMatchTextContent("42,400");
		await expect
			.element(screen.getByTestId("turn-info-sub-agents"))
			.toMatchTextContent("41,200 in · 3,100 out");
		await expect.element(panel).toMatchTextContent("Helpers");
	});

	it("shows no breakdown line when there were no helper calls", async () => {
		const screen = await renderWithApp(TurnInfo, { message: msg(STATS) });
		await screen.getByTestId("turn-info-dot").click();
		await expect.element(screen.getByTestId("turn-info-panel")).toBeInTheDocument();
		await expect.element(screen.getByTestId("turn-info-sub-agents")).not.toBeInTheDocument();
	});

	it("shows dashes, not null, for helper fields the database gave back as null", async () => {
		const nulls = {
			...STATS,
			subAgentCalls: 1,
			subAgentInputTokens: null,
			subAgentOutputTokens: null,
		};
		const screen = await renderWithApp(TurnInfo, { message: msg(nulls as unknown as TurnStats) });
		await screen.getByTestId("turn-info-dot").click();
		const text = screen.getByTestId("turn-info-sub-agents").element().textContent ?? "";
		expect(text).toContain("— in · — out");
		expect(text).not.toContain("null");
	});
});

describe("under an answer", () => {
	it("sits in ChatMessage's action row for an assistant answer", async () => {
		const screen = await renderWithApp(ChatMessage, { message: msg(STATS) });
		await expect.element(screen.getByTestId("turn-info-dot")).toBeInTheDocument();
	});
});

describe("the cost, read lazily", () => {
	const CONV = "0123456789abcdef01234567";
	const { cost: _cost, ...NO_COST } = STATS;
	void _cost;
	const answer = (body: unknown) => Response.json(body);
	afterEach(() => vi.unstubAllGlobals());

	it("shows … while it is read, then the cost in the deployment's currency", async () => {
		let release!: (r: Response) => void;
		const fetchMock = vi.fn(
			(_url: RequestInfo | URL) => new Promise<Response>((r) => (release = r))
		);
		vi.stubGlobal("fetch", fetchMock);
		const screen = await renderWithApp(TurnInfo, {
			message: msg(NO_COST),
			conversationId: CONV,
		});
		await screen.getByTestId("turn-info-dot").click();
		await expect.element(screen.getByTestId("turn-info-cost")).toMatchTextContent("…");
		expect(String(fetchMock.mock.calls[0][0])).toContain(
			`/api/v3/conversations/${CONV}/messages/${msg(NO_COST).id}/cost`
		);
		release(answer({ available: true, cost: "0.0042", currency: "EUR" }));
		await expect.element(screen.getByTestId("turn-info-cost")).toMatchTextContent("€0.0042");
	});

	it("shows — when there is no gateway, or nothing settled", async () => {
		for (const body of [{ available: false }, { available: true, cost: null }]) {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => answer(body))
			);
			const screen = await renderWithApp(TurnInfo, { message: msg(NO_COST), conversationId: CONV });
			await screen.getByTestId("turn-info-dot").click();
			await expect.poll(() => screen.getByTestId("turn-info-cost").element().textContent).toBe("—");
			await screen.unmount();
		}
	});

	it("asks once per message, however often the overlay is opened", async () => {
		const fetchMock = vi.fn(async () => answer({ available: false }));
		vi.stubGlobal("fetch", fetchMock);
		const screen = await renderWithApp(TurnInfo, { message: msg(NO_COST), conversationId: CONV });
		for (let i = 0; i < 3; i++) {
			await screen.getByTestId("turn-info-dot").click();
			await expect.element(screen.getByTestId("turn-info-panel")).toBeInTheDocument();
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		}
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("shows the provisional cost at once, then replaces it with the settled one", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => answer({ available: true, cost: "0.0123", currency: "USD" }))
		);
		const screen = await renderWithApp(TurnInfo, {
			message: msg({ ...STATS, cost: "0.0042 USD" }),
			conversationId: CONV,
		});
		await screen.getByTestId("turn-info-dot").click();
		await expect.element(screen.getByTestId("turn-info-cost")).toMatchTextContent("$0.0123");
	});

	it("keeps the provisional cost when the read has nothing better", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => answer({ available: false }))
		);
		const screen = await renderWithApp(TurnInfo, {
			message: msg({ ...STATS, cost: "0.0042 USD" }),
			conversationId: CONV,
		});
		await screen.getByTestId("turn-info-dot").click();
		await expect.element(screen.getByTestId("turn-info-cost")).toMatchTextContent("0.0042 USD");
	});

	it("does not ask when the message already has the settled cost", async () => {
		const fetchMock = vi.fn(async () => answer({ available: false }));
		vi.stubGlobal("fetch", fetchMock);
		const screen = await renderWithApp(TurnInfo, {
			message: msg({ ...STATS, cost: "0.0042", costCurrency: "USD", costSource: "gateway" }),
			conversationId: CONV,
		});
		await screen.getByTestId("turn-info-dot").click();
		await expect.element(screen.getByTestId("turn-info-cost")).toMatchTextContent("$0.0042");
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
