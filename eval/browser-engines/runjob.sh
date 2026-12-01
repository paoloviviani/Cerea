#!/bin/bash
# one job line from jobs.txt
export TMPDIR=/var/tmp/browseeval-tmp
E=/var/tmp/wt-browseeval/eval/browser-engines
line="$*"
if [[ "$line" == OURS* ]]; then
  set -- $line
  cd /var/tmp/wt-browseeval
  EVAL_ENGINE=ours EVAL_MODEL=$2 EVAL_VISION=$3 EVAL_TASK=$4 EVAL_RUN=$5 CEREA_TEST_NO_SANDBOX=1 timeout 500 $E/lock-run.sh npx vitest run --project=server src/lib/server/browser/engineEval.spec.ts 2>&1 | grep -E "^\[ours|Error|FAIL" | head -3
else
  cd $E; timeout 500 ./lock-run.sh $line 2>&1 | tail -2
fi
