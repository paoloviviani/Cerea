/**
 * A healthy event stream: an approval shows because an event said so, while the polls behind the
 * stream have slowed down. Every other spec ends the stream at once, leaving the page to its polls.
 */
import { routeApprovals } from "./agentsStub";
import { routeComputers } from "./computersStub";
import { expect, test, E2E_APP_BASE } from "./fixtures";

const DEVICE = "srv_e2e_feed";

interface FeedWindow extends Window {
	sendFeedEvent?: (event: string, data: object) => void;
}

test("an approval appears because of an event, sooner than the poll", async ({ page }) => {
	const pending: Record<string, unknown>[] = [];
	let reads = 0;
	// A stubbed route cannot stay open, so the page's own `fetch` answers the stream.
	await page.addInitScript(() => {
		// The test server speaks HTTP/1.1, over which the page opens no stream.
		Object.defineProperty(PerformanceResourceTiming.prototype, "nextHopProtocol", {
			get: () => "h2",
		});
		const real = window.fetch.bind(window);
		const encoder = new TextEncoder();
		window.fetch = async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.endsWith("/api/v3/events")) return real(input, init);
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					const write = (text: string) => controller.enqueue(encoder.encode(text));
					(window as FeedWindow).sendFeedEvent = (event, data) =>
						write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
					const heartbeat = setInterval(() => write(": heartbeat\n\n"), 5000);
					init?.signal?.addEventListener("abort", () => {
						clearInterval(heartbeat);
						controller.error(new DOMException("aborted", "AbortError"));
					});
				},
			});
			return new Response(stream, { headers: { "content-type": "text/event-stream" } });
		};
	});
	await routeComputers(page, [{ id: DEVICE, name: "e2e box", status: "paired", online: true }]);
	await routeApprovals(page, () => {
		reads += 1;
		return pending;
	});
	const send = (event: string, data: object) =>
		page.evaluate(([e, d]) => (window as FeedWindow).sendFeedEvent?.(e, d), [event, data] as const);

	await page.goto(`${E2E_APP_BASE}/projects`);
	await page.waitForFunction(() => !!(window as FeedWindow).sendFeedEvent);
	// The first read, and the one the snapshot asks for.
	await expect.poll(() => reads).toBeGreaterThan(0);
	const before = reads;
	await send("snapshot", {
		replies: [],
		approvals: [],
		tasks: [],
		agents: [],
		agentApprovals: [],
	});
	await expect.poll(() => reads).toBeGreaterThan(before);

	pending.push({
		sessionId: "agent_feed",
		workspaceId: "ws_e2e",
		sessionTitle: "waiting",
		request: {
			id: "perm-feed",
			sessionId: "agent_feed",
			tool: "bash",
			title: "Run it",
			patterns: [],
			metadata: {},
			always: [],
		},
	});
	// Longer than the poll without a stream: with one, nothing is read.
	await page.waitForTimeout(10_000);
	const bar = page.getByTestId("needs-you-inbox");
	await expect(bar).toHaveCount(0);

	await send("agent_approval", {
		computerId: DEVICE,
		agentId: "agent_feed",
		id: "perm-feed",
		state: "open",
	});
	await expect(bar).toContainText("1 waiting for you", { timeout: 4000 });
});
