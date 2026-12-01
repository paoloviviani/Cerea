// Spike shim (branch spike/browser-engines-2026-12 only): runs eval/browser-engines/ours.eval.ts under vitest
// so that the product loop's `$lib` imports resolve. Skipped unless EVAL_ENGINE=ours.
import { describe, it } from "vitest";
describe.skipIf(process.env.EVAL_ENGINE !== "ours")("engine eval: ours", () => {
	it("runs one task", async () => {
		const m = await import(/* @vite-ignore */ "../../../../eval/browser-engines/ours.eval.ts");
		await m.runOne();
	}, 600_000);
});
