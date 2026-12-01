// What a bare Electron costs idle on this machine: one window with a blank page, nothing of the
// app. Prints per-process CPU visible and hidden, in the smoke's format, so its idle budget can be
// read against the runner's floor. Informational: it asserts nothing.
const { app, BrowserWindow } = require("electron");
const SECONDS = Number(process.env.SMOKE_IDLE_SECONDS || 20);
const snap = () =>
	app
		.getAppMetrics()
		.map((m) => ({ pid: m.pid, type: m.type, cpu: m.cpu.cumulativeCPUUsage ?? 0 }));
async function measure(label) {
	const a = snap();
	const t0 = Date.now();
	await new Promise((r) => setTimeout(r, SECONDS * 1000));
	const b = snap();
	const secs = (Date.now() - t0) / 1000;
	let total = 0;
	const rows = b.map((p) => {
		const pct = ((p.cpu - (a.find((q) => q.pid === p.pid)?.cpu ?? p.cpu)) / secs) * 100;
		total += pct;
		return `  baseline ${label} pid ${p.pid} ${p.type}: ${pct.toFixed(2)}%`;
	});
	console.log(`baseline ${label}: ${total.toFixed(2)}% of one core over ${secs.toFixed(0)} s`);
	console.log(rows.join("\n"));
}
app.commandLine.appendSwitch("disable-gpu");
app.whenReady().then(async () => {
	const win = new BrowserWindow({ width: 900, height: 600, show: true });
	await win.loadURL("data:text/html,<h1>idle</h1>");
	await new Promise((r) => setTimeout(r, 3000));
	await measure("visible");
	win.hide();
	await new Promise((r) => setTimeout(r, 3000));
	await measure("hidden ");
	app.quit();
});
