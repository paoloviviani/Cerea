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
	chat: {
		dictation: "attachments/#dictation",
		attachments: "attachments/#attaching-files",
		images: "attachments/#images",
		"web-search-and-web-fetch": "chat-tools/#web-search-and-web-fetch",
		location: "chat-tools/#location",
		"plans-and-sub-agents": "chat-tools/#helpers",
		tools: "chat-tools/#tools",
		"scheduled-chats": "schedules/#chat-schedules",
		"turn-details-and-redaction": "chat-tools/#turn-details",
		memory: "chat-tools/#memory",
		skills: "chat-tools/#skills",
	},
	"chat-admin": {
		"everything-else-is-the-console": "chat-admin/#the-console",
		"__codelineno-0-1": "chat-admin/#assistant-instructions",
		"__codelineno-0-2": "chat-admin/#assistant-instructions",
		"__codelineno-0-3": "chat-admin/#assistant-instructions",
		"__codelineno-0-4": "chat-admin/#assistant-instructions",
		"__codelineno-0-5": "chat-admin/#assistant-instructions",
		"__codelineno-0-6": "chat-admin/#assistant-instructions",
		"__codelineno-0-7": "chat-admin/#assistant-instructions",
		"__codelineno-0-8": "chat-admin/#assistant-instructions",
		"__codelineno-0-9": "chat-admin/#assistant-instructions",
		"__codelineno-0-10": "chat-admin/#assistant-instructions",
		"__codelineno-0-11": "chat-admin/#assistant-instructions",
		"__codelineno-0-12": "chat-admin/#assistant-instructions",
		"__codelineno-0-13": "chat-admin/#assistant-instructions",
		"__codelineno-0-14": "chat-admin/#assistant-instructions",
		"__codelineno-0-15": "chat-admin/#assistant-instructions",
		"__codelineno-0-16": "chat-admin/#assistant-instructions",
		"__codelineno-0-17": "chat-admin/#assistant-instructions",
		"__codelineno-0-18": "chat-admin/#assistant-instructions",
		"__codelineno-0-19": "chat-admin/#assistant-instructions",
		"__codelineno-0-20": "chat-admin/#assistant-instructions",
		"__codelineno-0-21": "chat-admin/#assistant-instructions",
		"__codelineno-0-22": "chat-admin/#assistant-instructions",
		"__codelineno-0-23": "chat-admin/#assistant-instructions",
		"__codelineno-0-24": "chat-admin/#assistant-instructions",
		"__codelineno-0-25": "chat-admin/#assistant-instructions",
		"__codelineno-0-26": "chat-admin/#assistant-instructions",
		"__codelineno-0-27": "chat-admin/#assistant-instructions",
		"__codelineno-1-1": "chat-admin/#image-limits",
	},
	knowledge: {
		"for-operators": "chat-admin/#knowledge",
		"wide-embedding-models": "chat-admin/#wide-embedding-models",
	},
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
