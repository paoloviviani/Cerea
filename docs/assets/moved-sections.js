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
	office: {
		"the-document-service-cerea-documents-adr-0103": "office/#for-administrators",
		"office-previews-gotenberg-the-office-profile": "office/#for-administrators",
	},
	documents: {
		"decks-and-tables": "office/#when-you-get-an-office-file",
		"word-files-and-the-office-editor": "office-editor/#what-you-get",
	},
	artifacts: {
		"documents-tables-and-decks-and-when-you-get-a-word-excel-or-powerpoint-file":
			"office/#when-you-get-an-office-file",
		"word-and-pdf-of-a-document": "documents/#word-and-pdf",
	},
	pyodide: {
		"for-operators-and-maintainers": "pyodide/#for-operators",
		"installing-more-packages": "pyodide/#more-packages",
	},
	"office-editor": {
		"two-windows": "office-editor/#versions",
	},
	storage: {
		"for-developers": "storage/#how-it-works",
		"*": "storage/#how-it-works",
	},
	sandboxes: {
		"run-execute_code-on-the-server": "sandboxes/#turn-it-on",
		"the-api-for-the-curious": "sandboxes/#how-the-host-is-protected",
		"not-built-yet": "sandboxes/#sizing",
		"cloud-environments": "cloud-environments/#cloud-environments",
		"where-they-run": "cloud-environments/#where-they-run",
		"cloud-environments-on-another-host": "cloud-environments/#cloud-environments-on-another-host",
		"network-isolation": "cloud-environments/#network-isolation",
		"reaching-services-from-a-cloud-environment":
			"cloud-environments/#reaching-services-from-a-cloud-environment",
		"keeping-the-image-current-the-operators-job": "cloud-environments/#keeping-the-image-current",
		"using-them-the-agents-panel": "cloud-environments/#using-them",
		"server-api": "cloud-environments/#cloud-environments",
		// Line anchors of code blocks that are gone.
		"*": "sandboxes/#server-sandboxes",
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
