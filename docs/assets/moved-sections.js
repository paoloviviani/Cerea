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
	"agent-machines": {
		"*": "agent-machines/#coding-agents-getting-started",
		"agent-computers-getting-started": "agent-machines/#coding-agents-getting-started",
		"or-pair-a-disposable-container": "agent-machines/#a-disposable-container",
		"on-a-mac-without-docker": "galopin/#apples-container-on-a-mac",
		"the-panel": "agent-machines/#around-the-panel",
		"delegating-work": "agent-delegation/",
		"claude-code-with-your-own-subscription":
			"agent-engines/#claude-code-with-your-own-subscription",
		requirements: "agent-engines/#claude-code-with-your-own-subscription",
		setup: "agent-engines/#claude-code-with-your-own-subscription",
		"what-works": "agent-engines/#claude-code-with-your-own-subscription",
		limits: "agent-engines/#claude-code-with-your-own-subscription",
		"through-the-gateway-instead-of-a-subscription":
			"agent-engines/#claude-code-through-your-gateway",
		"terms-of-use": "agent-engines/#claude-code-with-your-own-subscription",
		"updating-galopin": "galopin/#updating-and-upgrading",
		"keep-it-running": "galopin/#keeping-it-running",
		"keeping-it-running": "galopin/#keeping-it-running",
		"upgrading-galopin": "galopin/#updating-and-upgrading",
		"removing-galopin": "galopin/#removing",
		"where-to-go-next": "agent-machines/#where-next",
	},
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
