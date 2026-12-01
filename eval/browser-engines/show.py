import json,sys
task=sys.argv[1]; n=int(sys.argv[2]) if len(sys.argv)>2 else 4
ls=[json.loads(l) for l in open('results/runs.jsonl')]
for d in [x for x in ls if x['task']==task][-n:]:
    print('==',d['engine'],d['model'],d['notes'],d.get('error'))
    print('ANS:',d['answer'][:300])
    x=d.get('extra') or {}
    for k in ('calls','cells','asks','trace','refused'):
        if k in x: print(k, json.dumps(x[k])[:int(sys.argv[3]) if len(sys.argv)>3 else 1800])
