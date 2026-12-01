#!/bin/bash
# One rerun job: ours <model> <vision 0|1> <run>  |  cdt <model> <vision 0|1> <run>. Browsers under the heavy-slot locks.
export TMPDIR=/var/tmp/browseloop-tmp
export BATCH=${BATCH:-B}
W=/var/tmp/wt-browseloop-spike
E=$W/eval/browser-engines
kind=$1; model=$2; vis=$3; run=$4
if [ "$kind" = ours ]; then
  cd $W
  EVAL_ENGINE=ours EVAL_MODEL=$model EVAL_VISION=$vis EVAL_TASK=T1 EVAL_RUN=$run CEREA_TEST_NO_SANDBOX=1 timeout 700 $E/lock-run.sh npx vitest run --project=server src/lib/server/browser/engineEval.spec.ts 2>&1 | grep -E "^\[ours|Error|FAIL|budget" | head -3
else
  cd $E
  v=""; [ "$vis" = 1 ] && v="--vision"
  timeout 700 ./lock-run.sh node run-mcp.ts --engine cdt --model $model $v --task T1 --run $run --gate count 2>&1 | tail -2
fi
