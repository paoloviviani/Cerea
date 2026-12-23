import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchWorkspaceFiles } from "./codeFileWatch";

/** A stand-in EventSource the test drives by hand. */
class FakeSource {
	static all: FakeSource[] = [];
	closed = false;
	onerror: (() => void) | null = null;
	listeners = new Map<string, (event: { data: string }) => void>();
	constructor(public url: string) {
		FakeSource.all.push(this);
	}
	addEventListener(name: string, fn: (event: { data: string }) => void) {
		this.listeners.set(name, fn);
	}
	close() {
		this.closed = true;
	}
	emit(name: string, data = "{}") {
		this.listeners.get(name)?.({ data });
	}
}

let hidden = false;
const setHidden = (value: boolean) => {
	hidden = value;
	document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
	vi.useFakeTimers();
	FakeSource.all = [];
	hidden = false;
	vi.stubGlobal("EventSource", FakeSource);
	vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const start = (extra: Partial<Parameters<typeof watchWorkspaceFiles>[0]> = {}) =>
	watchWorkspaceFiles({
		deviceId: "d",
		workspaceId: "ws",
		paths: [".", "src"],
		onChange: () => undefined,
		...extra,
	});

describe("the live-refresh stream", () => {
	it("names the paths in the URL and relays changes", () => {
		const onChange = vi.fn();
		const onOpen = vi.fn();
		const stop = start({ onChange, onOpen });
		const [source] = FakeSource.all;
		expect(source.url).toContain(
			"/api/v3/workspaces/files/events?computerId=d&workspaceId=ws&path=.&path=src"
		);
		source.emit("ready");
		expect(onOpen).toHaveBeenCalledTimes(1);
		source.emit("changed", JSON.stringify({ paths: ["a.ts"], overflow: false }));
		expect(onChange).toHaveBeenCalledWith({ paths: ["a.ts"], overflow: false });
		source.emit("changed", "not json");
		expect(onChange).toHaveBeenCalledTimes(1);
		stop();
		expect(source.closed).toBe(true);
	});

	it("holds no connection while the tab is hidden, and reopens when it is shown", () => {
		const stop = start();
		expect(FakeSource.all).toHaveLength(1);
		setHidden(true);
		expect(FakeSource.all[0].closed).toBe(true);
		vi.advanceTimersByTime(120_000);
		expect(FakeSource.all).toHaveLength(1); // nothing was retried in the background
		setHidden(false);
		expect(FakeSource.all).toHaveLength(2);
		stop();
	});

	it("does not start at all on a tab that is already hidden", () => {
		hidden = true;
		const stop = start();
		expect(FakeSource.all).toHaveLength(0);
		stop();
	});

	it("retries a dropped stream after 2 s, then 4 s, never faster, and resets once it is live", () => {
		const stop = start();
		FakeSource.all[0].onerror?.();
		vi.advanceTimersByTime(1999);
		expect(FakeSource.all).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(FakeSource.all).toHaveLength(2);
		FakeSource.all[1].onerror?.();
		vi.advanceTimersByTime(3999);
		expect(FakeSource.all).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(FakeSource.all).toHaveLength(3);
		FakeSource.all[2].emit("ready");
		FakeSource.all[2].onerror?.();
		vi.advanceTimersByTime(2000);
		expect(FakeSource.all).toHaveLength(4);
		stop();
		// Stopped: a late error opens nothing.
		FakeSource.all[3].onerror?.();
		vi.advanceTimersByTime(120_000);
		expect(FakeSource.all).toHaveLength(4);
	});
});
