/* eslint-disable */
import { startEval } from "./fixtures.ts";
import { TASKS } from "./tasks.ts";
const fx = await startEval();
console.log(fx.base);
console.log(
	(await (await fetch(`${fx.base}/helpdesk/T-1042`)).text()).length,
	(await (await fetch(`${fx.base}/spa`)).text()).length,
	(await (await fetch(`${fx.base}/table`)).text()).length
);
console.log(await TASKS[2].check(fx, '[{"id":17,"name":"x","salary":1}]'));
await fx.close();
