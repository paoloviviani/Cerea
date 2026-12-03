/**
 * The "copy a long description from one month to another" pattern of a real timesheet task
 * (the report of 2026-12-02), as one page under `/copy`. Nothing here leaves the machine.
 *
 *  - A month field (a read-only text input) that opens a list of month buttons; choosing one
 *    REPLACES the whole form (innerHTML), so every ref of the form changes, as a framework re-render does.
 *  - A scrollable textarea (3 rows, `placeholder="Max N characters"`) bound to its model through
 *    `input` and `change` only. October holds a long multi-line text (newlines, non-ASCII); November
 *    starts empty. `?len=` sets October's length, `?max=` the field's `maxlength`.
 *  - Actions > Save posts the visible month's text; the server keeps every save.
 */

export interface CopyState {
	/** Saved text by month label ("Oct", "Nov"). */
	saved: Map<string, string>;
	saves: Array<{ month: string; description: string }>;
}

export function newCopyState(): CopyState {
	return { saved: new Map(), saves: [] };
}

/** A deterministic text of exactly `length` characters, with newlines and non-ASCII. */
export function copyText(length = 1000): string {
	const lines = [
		"T2.2\tProvisioning and maintenance of resources to partners, è già così: naïve café.",
		"→ Synchronisation on additional computational needs (日本語, 中文, Ελληνικά, emoji 🚀).",
		"",
		"- bullet one: “quoted” text with <angle> & ampersand",
		"- bullet two: tab\tseparated and trailing spaces   ",
	];
	let out = "";
	for (let i = 0; out.length < length; i++) out += `${lines[i % lines.length]}\n`;
	// Cut on a code point, so the text stays valid.
	const chars = Array.from(out);
	let text = "";
	for (const c of chars) {
		if ((text + c).length > length) break;
		text += c;
	}
	return text.padEnd(length, ".");
}

export interface CopyOptions {
	/** `readonly` (default): a read-only input; `text`: an editable one that ignores typing and Enter. */
	picker?: "readonly" | "text";
	/** `button` (default), or `js`: an anchor with `href="javascript:void(0)"` and an icon glyph. */
	actions?: "button" | "js";
}

export function copyHtml(len: number, max: number, opts: CopyOptions = {}): string {
	const ro = opts.picker === "text" ? "" : " readonly";
	const actions =
		opts.actions === "js"
			? '<a href="javascript:void(0)" id="actions" class="dd">Actions <i class="glyph">\\ue5cf</i></a>'
			: '<button id="actions">Actions</button>';
	const october = JSON.stringify(copyText(len)).replace(/</g, "\\u003c");
	return `<!doctype html><html><head><meta charset="utf-8"><title>Copy fixture</title>
<style>
body{font:15px sans-serif;margin:24px}
.picker{border:1px solid #888;background:#fff;padding:6px;display:none;width:200px}
.picker.open{display:block}
.menu{display:none;list-style:none;margin:0;padding:4px;border:1px solid #888;background:#fff;width:120px}
.menu.open{display:block}
.toast{position:fixed;right:20px;top:20px;background:#2a2;color:#fff;padding:8px 14px}
textarea{width:480px;height:70px;overflow:auto}
</style></head><body>
<div id="app"></div>
<script>
(function () {
	var TEXT = { Oct: ${october}, Nov: "" };
	var vm = { month: "Oct" };
	var app = document.getElementById("app");
	function draw() {
		app.innerHTML =
			'<h1>Project timesheet</h1>' +
			'<input type="text" id="monthInput" value="' + (vm.month === "Oct" ? "October-2026" : "November-2026") + '"${ro}>' +
			'<div class="picker" id="picker"><button class="mon" data-m="Oct">Oct</button> <button class="mon" data-m="Nov">Nov</button></div>' +
			'<div style="display:inline-block">${actions}<ul class="menu" id="actionsMenu"><li><a href="#" id="save">Save</a></li></ul></div>' +
			'<h2>Short description of the activity</h2>' +
			'<textarea id="desc" rows="3" maxlength="${max}" placeholder="Max ${max} characters"></textarea>' +
			'<div id="toastHost"></div>';
		var ta = document.getElementById("desc");
		ta.value = TEXT[vm.month];
		["input", "change"].forEach(function (ev) { ta.addEventListener(ev, function () { TEXT[vm.month] = ta.value; }); });
		document.getElementById("monthInput").addEventListener("click", function () { document.getElementById("picker").classList.toggle("open"); });
		[].forEach.call(document.querySelectorAll(".mon"), function (b) {
			b.addEventListener("click", function () { vm.month = b.getAttribute("data-m"); draw(); });
		});
		document.getElementById("actions").addEventListener("click", function () { document.getElementById("actionsMenu").classList.toggle("open"); });
		document.getElementById("save").addEventListener("click", function (e) {
			e.preventDefault();
			fetch("/copy/api/save", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ month: vm.month, description: TEXT[vm.month] }) })
				.then(function () {
					var t = document.createElement("div"); t.className = "toast"; t.textContent = "Successfully saved.";
					document.body.appendChild(t); setTimeout(function () { t.remove(); }, 4000);
				});
		});
	}
	draw();
})();
</script></body></html>`;
}
