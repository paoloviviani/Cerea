/* eslint-disable */
/** OpenAI-compatible chat client with token metering. The key is read from a file, never logged. */
import fs from "node:fs";

const BASE = process.env.LLM_BASE ?? "https://api.cortecs.ai/v1";
const KEY = (
	process.env.CORTECS_KEY ??
	fs.readFileSync(
		process.env.CORTECS_KEY_FILE ?? "/home/ubuntu/.config/cerea-secrets/cortecs-2026-11-05.key",
		"utf8"
	)
).trim();
/** EUR per million tokens (api.cortecs.ai/v1/models, 2026-12-01). */
export const PRICE: Record<string, [number, number]> = {
	"qwen3-235b-a22b-instruct-2507": [0.75, 2.25],
	"gemma-4-31b-it": [0.2, 0.35],
	"ministral-8b-2512": [0.165, 0.165],
	"kimi-k3.1-pro": [1.833, 9.164],
};
export const costEur = (model: string, p: number, c: number) =>
	((PRICE[model]?.[0] ?? 1) * p + (PRICE[model]?.[1] ?? 3) * c) / 1e6;

export interface Meter {
	prompt: number;
	completion: number;
	calls: number;
}
export const newMeter = (): Meter => ({ prompt: 0, completion: 0, calls: 0 });

export async function chat(
	model: string,
	body: Record<string, unknown>,
	meter: Meter,
	signal?: AbortSignal
): Promise<any> {
	for (let i = 0; ; i++) {
		const r = await fetch(`${BASE}/chat/completions`, {
			method: "POST",
			signal,
			headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
			body: JSON.stringify({ model, temperature: 0, ...body }),
		});
		const txt = await r.text();
		if (!r.ok) {
			if (i < 2 && (r.status >= 500 || r.status === 429)) {
				await new Promise((s) => setTimeout(s, 1500));
				continue;
			}
			throw new Error(`LLM ${r.status}: ${txt.slice(0, 300)}`);
		}
		const j = JSON.parse(txt);
		meter.prompt += j.usage?.prompt_tokens ?? 0;
		meter.completion += j.usage?.completion_tokens ?? 0;
		meter.calls += 1;
		return j;
	}
}
