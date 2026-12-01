# Browser-agent engines eval (spike, 2026-12-01)

Not product code. Harness for comparing our browser runtime + loop (PR #435 head) with browser-use 1.0.9,
chrome-devtools-mcp 1.14.0 and @playwright/mcp 0.0.86 on local fixtures (`fixtures.ts`, `tasks.ts`: T1..T5).
Pins: `package.json` (+ lock), `requirements.lock.txt` (Python venv: `uv venv --python 3.13 .venv && uv pip install -r requirements.lock.txt`).
Run: `lock-run.sh node run-mcp.ts|run-bu.ts ...`; ours: `EVAL_ENGINE=ours EVAL_MODEL=.. EVAL_TASK=.. npx vitest run --project=server src/lib/server/browser/engineEval.spec.ts`.
Data: `results/runs.jsonl`, `aggregate.py`. Extension spike: `ext/`, `run-ext.ts` (xvfb-run). Gate proof for browser-use: `run-bu-gate.*`.
Models via api.cortecs.ai (key file path in `llm.ts`; the key is never committed).

## Loop-fix rerun (2026-12-01)

T1 only, on the branch with the PR #441 loop fixes. Data: `results-loopfix/runs.jsonl` (`batch`: `pre` = smoke runs before the
same-turn page fix, `A` = same-turn fix only, `B` = with reads kept across pages; `cdt` rows do not depend on the loop),
`results-loopfix/transcripts/` (the model's last request, tool results in full up to 3.5 KB). Run: `eval/browser-engines/job.sh ours|cdt MODEL 1 RUN`
(`BATCH=B`). Strong model: kimi-k3.1-pro (EUR 1.833 in / 9.164 out per M tokens, vision).
