/**
 * A small AngularJS-like timesheet app (plain JS, no framework), modelled on the traits that broke
 * a real browse task. Served by `fixtures.ts` under `/spa`. Nothing here leaves the machine.
 *
 *  - Hash routing: `#/timesheetEmployee` and `#/timesheetProject?id=&month=`.
 *  - Slow load: a route's content arrives from a delayed fetch (`?d=` ms, default 1200), and the
 *    project page then loads its work-package table with a second fetch. The page is only
 *    `loaded` after that second fetch.
 *  - A project row is a chevron button, a name `<a>` with a click handler and NO href (cursor
 *    pointer), a pencil button and hour cells.
 *  - A month picker popup (« year », Jan..Dec) over a text input.
 *  - A 1000-char scrollable textarea whose model is updated only on input and change events.
 *  - Actions > Save (`ng-click="vm.save()"`, an anchor without href) that does nothing, silently,
 *    until the page has loaded (with `?stuck=1` it never has); a toast "Successfully saved." after a
 *    real save. The Actions button toggles its menu: a second click closes it.
 */

export interface SpaState {
	/** Saved descriptions by `projectId:YYYY-MM`. */
	descriptions: Map<string, string>;
	/** Every save the server accepted. */
	saves: Array<{ id: string; month: string; description: string }>;
	/** Every save request the page sent (accepted or not). */
	saveRequests: number;
}

export const SPA_PROJECTS = [
	{ id: "1", name: "Alpha Platform" },
	{ id: "2", name: "Beta Migration" },
	{ id: "3", name: "Gamma Audit" },
];

/** A deterministic description of exactly `length` characters. */
export function spaDescription(name: string, month: string, length = 980): string {
	let out = "";
	for (let i = 1; out.length < length; i++)
		out += `${name} (${month}) work item ${i}: reviewed scope. `;
	return out.slice(0, length);
}

export function newSpaState(): SpaState {
	const descriptions = new Map<string, string>();
	for (const p of SPA_PROJECTS)
		descriptions.set(`${p.id}:2026-09`, spaDescription(p.name, "2026-09"));
	return { descriptions, saves: [], saveRequests: 0 };
}

export const SPA_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Improve fixture</title>
<style>
body{font:15px sans-serif;margin:24px}
.cur{cursor:pointer}
.picker{position:absolute;border:1px solid #888;background:#fff;padding:6px;display:none}
.picker.open{display:block}
.menu{display:none;list-style:none;margin:0;padding:4px;border:1px solid #888;position:absolute;background:#fff}
.menu.open{display:block}
.toast{position:fixed;right:20px;top:20px;background:#2a2;color:#fff;padding:8px 14px}
table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:2px 6px}
textarea{width:480px;height:80px;overflow:auto}
</style></head><body>
<div id="app"></div>
<script>
(function () {
	var q = new URLSearchParams(location.search);
	var delay = Number(q.get("d") || 1200);
	var app = document.getElementById("app");
	var MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
	var state = { month: "2026-09" };
	function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]; }); }
	function api(path) { return fetch("/spa/api/" + path + (path.indexOf("?") < 0 ? "?" : "&") + "d=" + delay).then(function (r) { return r.json(); }); }
	function monthLabel(m) { var p = m.split("-"); return MONTHS[Number(p[1]) - 1] + " " + p[0]; }
	function params() { var h = location.hash.split("?"); return new URLSearchParams(h[1] || ""); }
	function route() { return location.hash.split("?")[0].replace(/^#\\//, ""); }
	var seq = 0;

	function renderEmployee() {
		var my = ++seq;
		app.innerHTML = "<p>Loading…</p>";
		api("employee?month=" + state.month).then(function (data) {
			if (my !== seq) return;
			var rows = data.projects.map(function (p) {
				return '<tr data-id="' + p.id + '"><td><button class="chev" aria-expanded="false"><i></i></button></td>' +
					'<td><a class="proj cur" data-id="' + p.id + '">' + esc(p.name) + '</a></td>' +
					'<td><button class="pencil" title="Edit"><i></i></button></td>' +
					'<td style="color:red">✗</td>' +
					'<td>' + p.hours.join("</td><td>") + '</td></tr>';
			}).join("");
			app.innerHTML =
				'<h1>Employee Timesheet</h1>' +
				'<div><label>Month <input type="text" id="monthInput" value="' + monthLabel(state.month) + '" readonly></label>' +
				'<div class="picker" id="picker"><button id="prevYear">«</button> <span id="year">' + state.month.split("-")[0] + '</span> <button id="nextYear">»</button><div id="months"></div></div></div>' +
				'<label><input type="checkbox" id="showAll"> Show all</label> ' +
				'<div style="display:inline-block"><button id="actions">Actions</button><ul class="menu" id="actionsMenu"><li><a class="cur" id="exportAct">Export</a></li></ul></div>' +
				'<div id="banner">Timesheet validated for ' + monthLabel(state.month) + '</div>' +
				'<table><thead><tr><th></th><th>Project</th><th></th><th></th><th>W1</th><th>W2</th><th>W3</th><th>W4</th></tr></thead><tbody>' + rows + '</tbody></table>';
			wireEmployee();
		});
	}

	function wireEmployee() {
		var year = Number(state.month.split("-")[0]);
		var picker = document.getElementById("picker");
		function drawMonths() {
			document.getElementById("year").textContent = String(year);
			document.getElementById("months").innerHTML = MONTHS.map(function (m, i) { return '<button class="mon" data-i="' + (i + 1) + '">' + m + '</button>'; }).join("");
			[].forEach.call(document.querySelectorAll(".mon"), function (b) {
				b.addEventListener("click", function () {
					state.month = year + "-" + ("0" + b.getAttribute("data-i")).slice(-2);
					picker.classList.remove("open");
					renderEmployee();
				});
			});
		}
		document.getElementById("monthInput").addEventListener("click", function () { drawMonths(); picker.classList.add("open"); });
		document.getElementById("prevYear").addEventListener("click", function () { year--; drawMonths(); });
		document.getElementById("nextYear").addEventListener("click", function () { year++; drawMonths(); });
		document.getElementById("actions").addEventListener("click", function () { document.getElementById("actionsMenu").classList.toggle("open"); });
		[].forEach.call(document.querySelectorAll(".chev"), function (b) {
			b.addEventListener("click", function () { b.setAttribute("aria-expanded", b.getAttribute("aria-expanded") === "true" ? "false" : "true"); });
		});
		[].forEach.call(document.querySelectorAll("a.proj"), function (a) {
			a.addEventListener("click", function () { location.hash = "#/timesheetProject?id=" + a.getAttribute("data-id") + "&month=" + state.month; });
		});
		[].forEach.call(document.querySelectorAll(".pencil"), function (b) {
			b.addEventListener("click", function () { /* the pencil edits hours, not the description */ });
		});
	}

	function renderProject() {
		var my = ++seq;
		var id = params().get("id"), month = params().get("month") || state.month;
		var vm = { loaded: false, model: { desc: "" } };
		app.innerHTML = "<p>Loading…</p>";
		api("project?id=" + id + "&month=" + month).then(function (data) {
			if (my !== seq) return;
			vm.model.desc = data.description;
			app.innerHTML =
				'<h1>Project Timesheet: ' + esc(data.name) + '</h1>' +
				'<div style="display:inline-block"><button id="actions">Actions</button><ul class="menu" id="actionsMenu"><li><a class="cur" ng-click="vm.save()" id="save">Save</a></li></ul></div>' +
				'<p><label>Short description<br><textarea name="ProjectShortDescription" maxlength="1000" ng-model="vm.model.desc" aria-label="Project short description"></textarea></label></p>' +
				'<div id="wp">Loading work packages…</div><div id="toastHost"></div>';
			var ta = app.querySelector("textarea");
			ta.value = vm.model.desc;
			// The model follows the field only through these events, as ng-model does.
			["input", "change"].forEach(function (ev) { ta.addEventListener(ev, function () { vm.model.desc = ta.value; }); });
			document.getElementById("actions").addEventListener("click", function () { document.getElementById("actionsMenu").classList.toggle("open"); });
			document.getElementById("save").addEventListener("click", function () { vm.save(); });
			api("wp?id=" + id + "&month=" + month).then(function (wp) {
				if (my !== seq) return;
				document.getElementById("wp").innerHTML = '<table><tr><th>WP</th><th>Hours</th></tr>' +
					wp.rows.map(function (r) { return '<tr><td>' + esc(r.wp) + '</td><td>' + r.hours + '</td></tr>'; }).join("") + '</table>';
				// ?stuck=1: the page never reaches its loaded state, so Save keeps doing nothing.
				if (!q.get("stuck")) vm.loaded = true;
			});
		});
		vm.save = function () {
			// Silently does nothing until the page has finished loading, like the real app.
			if (!vm.loaded) return;
			fetch("/spa/api/save", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: id, month: month, description: vm.model.desc }) })
				.then(function (r) { return r.json(); })
				.then(function () {
					var t = document.createElement("div");
					t.className = "toast"; t.textContent = "Successfully saved.";
					document.body.appendChild(t);
					setTimeout(function () { t.remove(); }, 4000);
				});
		};
	}

	function go() { var r = route(); if (r === "timesheetProject") renderProject(); else renderEmployee(); }
	window.addEventListener("hashchange", go);
	if (!location.hash) location.hash = "#/timesheetEmployee"; else go();
})();
</script></body></html>`;
