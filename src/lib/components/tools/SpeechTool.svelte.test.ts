import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import SpeechTool from "./SpeechTool.svelte";

const fetchMock = vi.fn();
const status = {
	available: true,
	reachable: true,
	models: ["speech-a", "speech-b"],
	default: "speech-a",
	maxCharacters: 10_000,
};

beforeEach(() => {
	vi.stubGlobal("fetch", fetchMock);
	Object.defineProperty(URL, "createObjectURL", {
		configurable: true,
		value: vi.fn(() => "blob:speech"),
	});
	Object.defineProperty(URL, "revokeObjectURL", {
		configurable: true,
		value: vi.fn(),
	});
	fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
		if (init?.method === "POST") {
			return new Response(new Uint8Array([1, 2, 3]), {
				status: 200,
				headers: {
					"content-type": "audio/mpeg",
					"content-disposition": 'inline; filename="speech.mp3"',
				},
			});
		}
		return new Response(
			JSON.stringify({ voices: [{ id: "alto", label: "Alto (alto)" }], defaultVoice: null }),
			{ status: 200, headers: { "content-type": "application/json" } }
		);
	});
});

afterEach(async () => {
	await unmountRendered();
	document.body.innerHTML = "";
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

function voicesReply(ids: string[], defaultVoice: string | null = null): Response {
	return new Response(
		JSON.stringify({ voices: ids.map((id) => ({ id, label: id })), defaultVoice }),
		{ status: 200, headers: { "content-type": "application/json" } }
	);
}

function audioReply(): Response {
	return new Response(new Uint8Array([1]), {
		status: 200,
		headers: { "content-type": "audio/mpeg" },
	});
}

const sent = () =>
	fetchMock.mock.calls
		.filter((call) => call[1]?.method === "POST")
		.map((call) => JSON.parse(String(call[1].body)) as Record<string, unknown>);

describe("Speech tool", () => {
	it.each([
		["bass", "bass"],
		[null, "alto"],
		["gone", "alto"],
	])("preselects the default voice %j, else the first", async (defaultVoice, expected) => {
		fetchMock.mockImplementation(async () => voicesReply(["alto", "bass"], defaultVoice));
		const view = await renderWithApp(SpeechTool, { status });
		await expect.element(view.getByRole("option", { name: "bass" })).toBeInTheDocument();
		await expect.element(view.getByLabelText("Voice", { exact: true })).toHaveValue(expected);
	});

	it("offers an empty optional voice field when there is no list", async () => {
		fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
			init?.method === "POST" ? audioReply() : voicesReply([])
		);
		const view = await renderWithApp(SpeechTool, { status });
		await expect.element(view.getByText("Leave empty for the default voice")).toBeVisible();
		await expect.element(view.getByLabelText("Voice", { exact: true })).toHaveValue("");
		await view.getByLabelText("Text to speak").fill("Hello");
		await view.getByTestId("speech-submit").click();
		await expect
			.element(view.getByText("Model: speech-a · Default voice · Speed: 1"))
			.toBeVisible();
		expect(sent()[0]).not.toHaveProperty("voice");
	});

	it("never sends or shows the voices of a model no longer selected", async () => {
		let slow: (reply: Response) => void = () => {};
		fetchMock.mockImplementation((url: string, init?: RequestInit) => {
			if (init?.method === "POST") return Promise.resolve(audioReply());
			if (url.includes("speech-b")) return new Promise<Response>((done) => (slow = done));
			return Promise.resolve(voicesReply(["alto"]));
		});
		const view = await renderWithApp(SpeechTool, { status });
		const voice = view.getByLabelText("Voice", { exact: true });
		const model = view.getByLabelText("Speech model");
		await expect.element(voice).toHaveValue("alto");
		await view.getByLabelText("Text to speak").fill("Hello");

		// The new model's voices are still on their way: the old voice is gone.
		await model.selectOptions("speech-b");
		await expect.element(voice).toHaveValue("");
		await view.getByTestId("speech-submit").click();
		await expect.element(view.getByTestId("speech-result")).toBeVisible();
		expect(sent()[0]).toMatchObject({ model: "speech-b" });
		expect(sent()[0]).not.toHaveProperty("voice");

		// Back to the first model, then the slow reply for the second one lands.
		const answerSecond = slow;
		await model.selectOptions("speech-a");
		await expect.element(voice).toHaveValue("alto");
		answerSecond(voicesReply(["tenor"]));
		await new Promise((done) => setTimeout(done, 50));
		await expect.element(voice).toHaveValue("alto");
		expect(view.getByRole("option", { name: "tenor" }).elements()).toHaveLength(0);
	});

	it("synthesizes text with voice and speed and offers audio playback and download", async () => {
		const view = await renderWithApp(SpeechTool, { status });
		await view.getByLabelText("Text to speak").fill("Hello there");
		await view.getByLabelText("Speaking speed").fill("1.5");
		await view.getByTestId("speech-submit").click();

		await expect.element(view.getByTestId("speech-result")).toBeVisible();
		const post = fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
		expect(post).toBeDefined();
		expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({
			input: "Hello there",
			model: "speech-a",
			voice: "alto",
			speed: 1.5,
			response_format: "mp3",
		});
		await expect
			.element(view.getByLabelText("Generated speech audio"))
			.toHaveAttribute("src", "blob:speech");
		await expect
			.element(view.getByTestId("speech-download"))
			.toHaveAttribute("download", "speech.mp3");
	});

	it("explains when no speech model is available", async () => {
		const view = await renderWithApp(SpeechTool, {
			status: { ...status, available: false, models: [], default: null },
		});
		await expect.element(view.getByText(/No speech model is set up for you/)).toBeVisible();
		await expect.element(view.getByTestId("speech-unavailable")).toBeVisible();
		expect(view.getByTestId("speech-form").elements()).toHaveLength(0);
	});
});
