// Sections that moved to another page of this site. A link to an old address
// (docs/chat/#scheduled-chats) keeps working: on the old page, a hash that
// names no element here is looked up below and sent to where the text is now.
//
// Shape: { "<old page>": { "<old heading id>": "<new page>/#<heading id>" } }.
// "*" is where every other hash of a page that no longer has content goes.
// scripts/docs-check-moved.py checks that every target exists; run it after
// `mkdocs build`. Add an entry whenever a published heading moves to another
// page, and keep the old ones: release notes link to them.
const MOVED_SECTIONS = {
	"agent-machines": { "keeping-it-running": "agent-machines-reference/#keeping-it-running" },
};

(function () {
	const path = location.pathname.replace(/index\.html$/, "").replace(/\/$/, "");
	const page = path.slice(path.lastIndexOf("/") + 1);
	const moved = MOVED_SECTIONS[page];
	if (!moved || location.hash.length < 2) return;
	const id = decodeURIComponent(location.hash.slice(1));
	if (document.getElementById(id)) return;
	const target = moved[id] || moved["*"];
	if (target) location.replace(path.slice(0, path.lastIndexOf("/") + 1) + target);
})();
