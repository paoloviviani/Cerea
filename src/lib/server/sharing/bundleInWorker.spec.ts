/**
 * The cap on bundling threads (ADR 0150 item 3): never more than three alive at once, and a call
 * that waits too long for one gives up (null: the raw page is served). The thread is a fake that
 * never answers, so the count is exact and nothing depends on timing of real parsing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ live: 0, peak: 0, created: 0, options: [] as unknown[] }));

vi.mock("node:worker_threads", async () => {
	const { EventEmitter } = await import("node:events");
	class Worker extends EventEmitter {
		constructor(_src: string, options: unknown) {
			super();
			fake.live += 1;
			fake.created += 1;
			fake.peak = Math.max(fake.peak, fake.live);
			fake.options.push(options);
		}
		async terminate() {
			await Promise.resolve();
			fake.live -= 1;
			this.emit("exit", 1);
		}
		answer(html: string) {
			this.emit("message", { ok: true, html });
		}
	}
	return { Worker, parentPort: null, workerData: null };
});
vi.mock("./pageBundle.worker.ts?nodeWorkerSource", () => ({ default: "// worker" }));

import { logger } from "#lib/server/logger.ts";
import {
	bundleInWorker,
	liveBundleWorkers,
	MAX_BUNDLE_WORKERS,
	type BundleJob,
} from "./bundleInWorker";

const job: BundleJob = { html: "<p>hi</p>", path: "a.html", deck: false, files: {} };

afterEach(() => {
	vi.restoreAllMocks();
	fake.live = fake.peak = fake.created = 0;
	fake.options = [];
});

describe("bundleInWorker's thread cap", () => {
	it("never runs more than three threads at once, and starts the timer when a thread starts", async () => {
		// Each thread times out on its own after 60 ms; ten calls queue behind three slots.
		const results = await Promise.all(
			Array.from({ length: 10 }, () => bundleInWorker(job, 60, 10_000))
		);
		expect(results.every((r) => r === null)).toBe(true);
		expect(fake.created).toBe(10);
		expect(fake.peak).toBeLessThanOrEqual(MAX_BUNDLE_WORKERS);
		expect(fake.peak).toBe(MAX_BUNDLE_WORKERS);
		expect(liveBundleWorkers()).toBe(0);
		expect(fake.live).toBe(0);
	});

	it("gives the thread an empty environment and keeps its memory limit", async () => {
		await bundleInWorker(job, 10);
		expect(fake.options[0]).toMatchObject({
			env: {},
			resourceLimits: { maxOldGenerationSizeMb: 512 },
		});
	});

	it("returns null for a call that waits too long for a thread, without starting one", async () => {
		const warn = vi.spyOn(logger, "warn");
		const busy = Array.from({ length: MAX_BUNDLE_WORKERS }, () => bundleInWorker(job, 400, 10_000));
		const waited = Date.now();
		const out = await bundleInWorker(job, 400, 30);
		expect(out).toBeNull();
		expect(Date.now() - waited).toBeLessThan(300);
		expect(fake.created).toBe(MAX_BUNDLE_WORKERS);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("too many bundlings"));
		await Promise.all(busy);
		expect(liveBundleWorkers()).toBe(0);
	});
});
