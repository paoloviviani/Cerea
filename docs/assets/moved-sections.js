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
	"browser-runtime": {
		"*": "browser-use/#a-separate-browser-with-galopin",
		"what-the-browser-may-do-the-ceiling": "browser-use/#what-the-assistant-can-do",
		"if-something-is-off": "browser-use/#if-something-is-off",
		"signing-in-to-a-site": "browser-use/#a-separate-browser-with-galopin",
		"in-the-desktop-app": "browser-use/#the-desktop-apps-panel",
	},
	"browser-use": {
		"browser-use": "browser-use/#letting-cerea-use-a-browser",
		"what-users-see": "browser-use/#use-it-in-a-chat",
		"what-it-needs": "browser-use/#which-browser",
		"sites-that-block-anonymous-browsers-verifications":
			"browser-use/#sites-that-refuse-automated-browsers",
		"in-the-desktop-app": "browser-use/#the-desktop-apps-panel",
		"for-users-without-agents": "browser-use/#a-separate-browser-with-galopin",
		"moving-from-the-old-browser": "browser-use/#if-something-is-off",
		"settings-operators": "browser-use/#for-administrators",
		"cost-and-safety": "browser-use/#for-administrators",
		"for-developers": "browser-use/#for-administrators",
	},
	browser: {
		"the-headless-browser-web-fetch": "browser/#reading-web-pages-headless-browser",
		"pdfs-documents-and-long-pages": "browser/#how-a-page-is-read",
		"refused-addresses-feeds-and-feed-links": "browser/#how-a-page-is-read",
		"the-render-option": "browser/#how-a-page-is-read",
		"cookie-notices": "browser/#how-a-page-is-read",
		"slide-decks-as-pdf": "browser/#turning-it-on",
		"version-pin": "browser/#keep-the-versions-matched",
		"details-in-the-service-definition": "browser/#how-it-is-boxed-in",
	},
	connectors: {
		"connectors-for-coding-agents": "connectors/#coding-agents",
		"apps-from-connectors": "connectors/#apps-from-a-connector",
		"files-and-the-browser-on-your-computer": "connectors/#folders-you-share-from-the-desktop-app",
	},
	"local-connectors": {
		"nodejs-for-the-browser": "browser-use/#a-separate-browser-with-galopin",
		"apps-from-local-connectors": "local-connectors/#lifecycle-and-limits",
		"a-browser-as-a-local-connector": "browser-use/#a-separate-browser-with-galopin",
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
