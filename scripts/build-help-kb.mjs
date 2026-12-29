#!/usr/bin/env node
/**
 * Builds Cerea's embedded help knowledge base (`src/lib/server/help/helpKb.json`)
 * covering ALL components of the Cerea ecosystem in this repository:
 *   - Cerea chat app & UI (user guides)
 *   - Knowledge bases, projects & memory
 *   - Files, artifacts, Office documents & editor
 *   - Connectors (remote MCP, Google Workspace, Microsoft, local connectors)
 *   - Browser & browser-use runtime
 *   - Code sandbox (Pyodide & server sandboxes)
 *   - galopin (coding-agent daemon, CLI, permissions, PROTOCOL reference)
 *   - Pystino gateway integration & contracts (as documented in this repo)
 *   - Deploy kit (`kit/README.md`, `kit/.env.example`, configuration keys)
 *   - Desktop app (`docs/dev/desktop-app.md`)
 *   - Developer architecture notes (`docs/dev/*.md`)
 *   - Live source metadata (routes, keyboard shortcuts, slash commands,
 *     built-in tools, galopin Go subcommands)
 *
 * Run with:
 *   node scripts/build-help-kb.mjs
 */

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const OUT_FILE = join(ROOT, "src/lib/server/help/helpKb.json");

const MAX_CHUNK_CHARS = 1150;
const MIN_CHUNK_CHARS = 80;
const OVERLAP_CHARS = 140;

const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const SENTENCE_END_RE = /(?<=[.!?])[.!?]*\s+(?=[^\s])/;

/**
 * Curated documentation sources across the entire Cerea repository.
 */
const DOC_SOURCES = [
	// Core Cerea user guides
	{ file: "docs/index.md", category: "Overview", component: "chat", audience: "user", route: "/", title: "Cerea overview" },
	{ file: "docs/features.md", category: "Overview", component: "chat", audience: "user", route: "/", title: "Cerea features" },
	{ file: "docs/comparison.md", category: "Overview", component: "chat", audience: "user", route: "/", title: "Feature comparison" },
	{ file: "docs/chat.md", category: "Chat", component: "chat", audience: "user", route: "/", title: "Chat guide" },
	{ file: "docs/knowledge.md", category: "Knowledge & projects", component: "knowledge", audience: "user", route: "/resources?tab=kb", title: "Knowledge bases and projects" },
	{ file: "docs/artifacts.md", category: "Files & documents", component: "office", audience: "user", route: "/", title: "Files and previews" },
	{ file: "docs/documents.md", category: "Files & documents", component: "office", audience: "user", route: "/tools/extraction", title: "Document extraction" },
	{ file: "docs/office.md", category: "Files & documents", component: "office", audience: "user", route: "/", title: "Office documents" },
	{ file: "docs/office-editor.md", category: "Files & documents", component: "office", audience: "user", route: "/", title: "Document editor" },
	{ file: "docs/office-editor-setup.md", category: "Files & documents", component: "office", audience: "operator", route: "/admin", title: "Document editor setup" },
	{ file: "docs/pyodide.md", category: "Code & sandbox", component: "sandbox", audience: "user", route: "/", title: "Running Python in your browser" },
	{ file: "docs/sandboxes.md", category: "Code & sandbox", component: "sandbox", audience: "operator", route: "/admin", title: "Server sandboxes" },
	{ file: "docs/skills.md", category: "Skills", component: "chat", audience: "user", route: "/resources?tab=skills", title: "Skills" },
	{ file: "docs/connectors.md", category: "Connectors", component: "connectors", audience: "user", route: "/resources?tab=mcp", title: "Connectors" },
	{ file: "docs/connectors-google-workspace.md", category: "Connectors", component: "connectors", audience: "operator", route: "/resources?tab=mcp", title: "Google Workspace connector" },
	{ file: "docs/connectors-microsoft.md", category: "Connectors", component: "connectors", audience: "operator", route: "/resources?tab=mcp", title: "Microsoft connector" },
	{ file: "docs/local-connectors.md", category: "Connectors", component: "connectors", audience: "user", route: "/resources?tab=agents", title: "Local connectors" },
	{ file: "docs/browser.md", category: "Browser", component: "browser", audience: "user", route: "/", title: "Web browsing" },
	{ file: "docs/browser-use.md", category: "Browser", component: "browser", audience: "user", route: "/", title: "Using the browser panel" },
	{ file: "docs/browser-runtime.md", category: "Browser", component: "browser", audience: "operator", route: "/admin", title: "Browser runtime" },
	{ file: "docs/notifications.md", category: "Settings", component: "chat", audience: "user", route: "/settings/notifications", title: "Notifications" },
	{ file: "docs/storage.md", category: "Settings", component: "chat", audience: "operator", route: "/settings/application", title: "Storage and files" },

	// Agents & galopin
	{ file: "docs/code-panel.md", category: "Agents & galopin", component: "galopin", audience: "user", route: "/code", title: "Agents panel" },
	{ file: "docs/agent-machines.md", category: "Agents & galopin", component: "galopin", audience: "user", route: "/code", title: "Pairing a computer" },
	{ file: "docs/coding-agents-setup.md", category: "Agents & galopin", component: "pystino", audience: "user", route: "/code", title: "Connecting Cline & coding agents" },
	{ file: "docs/agent-machines-reference.md", category: "Agents & galopin", component: "galopin", audience: "operator", route: "/code", title: "Agent machines reference" },
	{ file: "agent/README.md", category: "Agents & galopin", component: "galopin", audience: "operator", route: "/code", title: "galopin machine agent" },

	// Admin, Pystino gateway, configuration & deploy kit
	{ file: "docs/chat-admin.md", category: "Administration", component: "admin", audience: "operator", route: "/admin", title: "Administration" },
	{ file: "docs/configuration.md", category: "Deploy kit & Pystino", component: "kit", audience: "operator", route: "/admin", title: "Configuration reference" },
	{ file: "docs/deploy.md", category: "Deploy kit & Pystino", component: "kit", audience: "operator", route: "/admin", title: "Deployment guide" },
	{ file: "docs/deploy-kit.md", category: "Deploy kit & Pystino", component: "kit", audience: "operator", route: "/admin", title: "Deploy kit overview" },
	{ file: "docs/reference.md", category: "Deploy kit & Pystino", component: "pystino", audience: "operator", route: "/admin", title: "Reference index" },
	{ file: "kit/README.md", category: "Deploy kit & Pystino", component: "kit", audience: "operator", route: "/admin", title: "Cerea deploy kit" },
	{ file: "MAINTAINING.md", category: "Architecture", component: "dev", audience: "developer", route: "/admin", title: "Maintaining Cerea" },
];

/**
 * Developer / subsystem docs under `docs/dev/*.md`.
 */
const DEV_COMPONENT_MAP = {
	"desktop-app.md": { component: "desktop", category: "Desktop app", route: "/" },
	"models.md": { component: "pystino", category: "Deploy kit & Pystino", route: "/resources?tab=models" },
	"mcp-connectors.md": { component: "connectors", category: "Connectors", route: "/resources?tab=mcp" },
	"knowledge-projects.md": { component: "knowledge", category: "Knowledge & projects", route: "/resources?tab=kb" },
	"code-panel.md": { component: "galopin", category: "Agents & galopin", route: "/code" },
	"adr-0135-code-panel-ide-lite.md": { component: "galopin", category: "Agents & galopin", route: "/code" },
	"configuration-keys.md": { component: "kit", category: "Deploy kit & Pystino", route: "/admin" },
	"file-storage.md": { component: "chat", category: "Settings", route: "/settings/application" },
	"euro-office.md": { component: "office", category: "Files & documents", route: "/" },
	"document-tools.md": { component: "office", category: "Files & documents", route: "/" },
	"native-documents.md": { component: "office", category: "Files & documents", route: "/" },
	"office-previews.md": { component: "office", category: "Files & documents", route: "/" },
	"browser-use.md": { component: "browser", category: "Browser", route: "/" },
	"schedules.md": { component: "chat", category: "Chat", route: "/tools/schedules" },
	"skills.md": { component: "chat", category: "Skills", route: "/resources?tab=skills" },
	"push-notifications.md": { component: "chat", category: "Settings", route: "/settings/notifications" },
	"background-tasks.md": { component: "chat", category: "Chat", route: "/" },
	"plan-and-subagents.md": { component: "chat", category: "Chat", route: "/" },
};

/** Remove MkDocs admonitions/HTML comments/images to keep chunks clean for LLM & preview. */
function cleanMarkdown(raw) {
	return raw
		.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/!\[[^\]]*\]\([^)]+\)/g, "")
		.replace(/\{\s*\.[\w\- ]+\s*\}/g, "")
		.replace(/\r\n/g, "\n")
		.trim();
}

function splitSections(text) {
	const path = [];
	let body = [];
	let current = [];
	const out = [];

	const flush = () => {
		const joined = body.join("\n").trim();
		if (joined) out.push({ headings: [...current], body: joined });
		body = [];
	};

	for (const line of text.split("\n")) {
		const match = HEADING_RE.exec(line);
		if (!match) {
			body.push(line);
			continue;
		}
		flush();
		const level = match[1].length;
		const headingText = match[2].trim();
		path.splice(level - 1);
		while (path.length < level - 1) path.push("");
		path[level - 1] = headingText;
		current = path.filter(Boolean);
	}
	flush();
	return out;
}

function tail(text, overlap) {
	if (overlap <= 0 || !text) return "";
	const piece = text.slice(-overlap);
	const space = piece.indexOf(" ");
	return space === -1 ? piece : piece.slice(space + 1);
}

function packParagraphs(body, limit, overlap) {
	const atoms = [];
	for (const rawPara of body.split(/\n\s*\n/)) {
		const para = rawPara.trim();
		if (!para) continue;
		let first = true;
		for (const rawSentence of para.split(SENTENCE_END_RE)) {
			let sentence = rawSentence.trim();
			if (!sentence) continue;
			while (sentence.length > limit) {
				let cut = sentence.lastIndexOf(" ", limit);
				if (cut <= 0) cut = limit;
				atoms.push({ text: sentence.slice(0, cut).trim(), startsParagraph: first });
				sentence = sentence.slice(cut).trim();
				first = false;
			}
			if (sentence) {
				atoms.push({ text: sentence, startsParagraph: first });
				first = false;
			}
		}
	}

	const chunks = [];
	let current = "";
	for (const atom of atoms) {
		const joiner = atom.startsParagraph ? "\n\n" : " ";
		const candidate = current ? `${current}${joiner}${atom.text}` : atom.text;
		if (candidate.length <= limit || !current) {
			current = candidate;
		} else {
			chunks.push(current.trim());
			const carry = tail(current, overlap);
			current = carry ? `${carry}${joiner}${atom.text}` : atom.text;
		}
	}
	if (current.trim()) chunks.push(current.trim());
	return chunks;
}

function slugify(value) {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
}

function extractKeywords(...parts) {
	const stop = new Set([
		"the",
		"and",
		"for",
		"with",
		"that",
		"this",
		"from",
		"into",
		"your",
		"you",
		"are",
		"was",
		"will",
		"can",
		"not",
		"but",
		"all",
		"any",
		"one",
		"use",
		"using",
		"how",
		"what",
		"when",
		"where",
		"which",
		"who",
		"why",
	]);
	const counts = new Map();
	const combined = parts.filter(Boolean).join(" ").toLowerCase();
	for (const token of combined.match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? []) {
		if (stop.has(token)) continue;
		counts.set(token, (counts.get(token) ?? 0) + 1);
	}
	return [...counts.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 12)
		.map(([k]) => k);
}

function inferRoute(headings, fallbackRoute) {
	const joined = headings.join(" ").toLowerCase();
	if (joined.includes("schedule")) return "/tools/schedules";
	if (joined.includes("extract") && joined.includes("document")) return "/tools/extraction";
	if (joined.includes("transcrib")) return "/tools/transcription";
	if (joined.includes("model")) return "/resources?tab=models";
	if (joined.includes("memory")) return "/resources?tab=memory";
	if (joined.includes("knowledge")) return "/resources?tab=kb";
	if (joined.includes("skill")) return "/resources?tab=skills";
	if (joined.includes("local connector")) return "/resources?tab=agents";
	if (joined.includes("connector") || joined.includes("mcp")) return "/resources?tab=mcp";
	if (joined.includes("notification")) return "/settings/notifications";
	if (joined.includes("usage") || joined.includes("billing") || joined.includes("quota"))
		return "/settings/usage";
	if (joined.includes("review log")) return "/settings/review-log";
	if (joined.includes("project")) return "/projects";
	if (joined.includes("admin")) return "/admin";
	if (joined.includes("galopin") || joined.includes("agent") || joined.includes("pair"))
		return fallbackRoute === "/code" ? "/code" : fallbackRoute;
	return fallbackRoute;
}

function addMarkdownFile(entries, spec) {
	const fullPath = join(ROOT, spec.file);
	let raw;
	try {
		raw = readFileSync(fullPath, "utf8");
	} catch {
		return false;
	}
	const cleaned = cleanMarkdown(raw);
	const secs = splitSections(cleaned);
	let index = 0;
	for (const sec of secs) {
		const packed = packParagraphs(sec.body, MAX_CHUNK_CHARS, OVERLAP_CHARS);
		const headingTitle = sec.headings[sec.headings.length - 1] ?? spec.title;
		for (const chunkText of packed) {
			if (chunkText.length < MIN_CHUNK_CHARS) continue;
			index += 1;
			const id = `doc:${slugify(spec.file.replace(/\.md$/, ""))}:${index}`;
			entries.push({
				id,
				title: headingTitle,
				section: sec.headings.length > 1 ? sec.headings.slice(0, -1).join(" › ") : spec.title,
				category: spec.category,
				component: spec.component,
				audience: spec.audience,
				headings: sec.headings,
				text: chunkText,
				keywords: extractKeywords(
					headingTitle,
					sec.headings.join(" "),
					spec.category,
					spec.component,
					chunkText
				),
				route: inferRoute(sec.headings, spec.route),
				source: spec.file,
			});
		}
	}
	return true;
}

function collectMarkdownChunks(entries) {
	let docCount = 0;
	for (const spec of DOC_SOURCES) {
		if (addMarkdownFile(entries, spec)) docCount += 1;
	}

	// Collect developer subsystem docs in docs/dev/ (skip our own status file).
	const devDir = join(ROOT, "docs/dev");
	for (const name of readdirSync(devDir).sort()) {
		if (!name.endsWith(".md") || name === "help-guide-status.md") continue;
		const mapped = DEV_COMPONENT_MAP[name] ?? {
			component: "dev",
			category: "Architecture",
			route: "/admin",
		};
		const title = name
			.replace(/\.md$/, "")
			.replace(/-/g, " ")
			.replace(/^\w/, (c) => c.toUpperCase());
		if (
			addMarkdownFile(entries, {
				file: `docs/dev/${name}`,
				category: mapped.category,
				component: mapped.component,
				audience: "developer",
				route: mapped.route,
				title,
			})
		) {
			docCount += 1;
		}
	}

	return docCount;
}

function collectGalopinProtocolSummary(entries) {
	const fullPath = join(ROOT, "agent/PROTOCOL.md");
	let raw;
	try {
		raw = readFileSync(fullPath, "utf8");
	} catch {
		return false;
	}
	// Index protocol sections capped so protocol details don't crowd out user docs.
	const secs = splitSections(cleanMarkdown(raw));
	let count = 0;
	const maxEntries = 140;
	for (const sec of secs) {
		if (count >= maxEntries) break;
		const headingTitle = sec.headings[sec.headings.length - 1] ?? "galopin protocol";
		const body = sec.body.trim();
		if (body.length < MIN_CHUNK_CHARS) continue;
		const snippet = body.length > MAX_CHUNK_CHARS ? `${body.slice(0, MAX_CHUNK_CHARS).trimEnd()}…` : body;
		count += 1;
		entries.push({
			id: `proto:galopin:${count}`,
			title: headingTitle,
			section: sec.headings.length > 1 ? sec.headings.slice(0, -1).join(" › ") : "galopin protocol",
			category: "Agents & galopin",
			component: "galopin",
			audience: "developer",
			headings: sec.headings,
			text: snippet,
			keywords: extractKeywords("galopin", "protocol", headingTitle, sec.headings.join(" "), snippet),
			route: "/code",
			source: "agent/PROTOCOL.md",
		});
	}
	return count > 0;
}

function walkPageRoutes(dir, out = []) {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) {
			walkPageRoutes(full, out);
		} else if (name === "+page.svelte") {
			const rel = relative(join(ROOT, "src/routes"), dirname(full)).replace(/\\/g, "/");
			if (rel.startsWith("s/") || rel.startsWith("login") || rel.startsWith("logout")) continue;
			out.push(rel ? `/${rel}` : "/");
		}
	}
	return out.sort();
}

function extractSourceEntries(entries) {
	// 1. Pystino gateway & Cerea ecosystem overview
	entries.push({
		id: "src:ecosystem:pystino",
		title: "Cerea ecosystem: Chat app, Pystino gateway, galopin, and deploy kit",
		section: "Architecture overview",
		category: "Deploy kit & Pystino",
		component: "pystino",
		audience: "operator",
		headings: ["Cerea ecosystem"],
		text: [
			"Cerea consists of three repositories that work together as one product:",
			"",
			"- **Cerea (this repository)**: the SvelteKit chat app, the `/code` Agents panel, **galopin** (the Go machine agent under `agent/`), the desktop app (`desktop/`), and the **deploy kit** (`kit/`).",
			"- **Pystino** (separate repository): the OpenAI-compatible `/v1` model gateway providing model routing, accounting, quotas, redaction, OIDC sign-in, embeddings (`/v1/embeddings`), and the admin console (`/console`). Cerea talks to Pystino exclusively over `/v1`.",
			"- **ai-stack** (private): architecture decision records (ADRs), reports, and roadmap.",
			"",
			"In the embedded Help Guide, Pystino coverage reflects how Cerea integrates with Pystino (models, embeddings, search, document readers, transcription, quotas, and admin APIs). Pystino's own internal source code lives in its separate repository.",
		].join("\n"),
		keywords: ["pystino", "galopin", "kit", "gateway", "embeddings", "quotas", "oidc", "console", "architecture", "ecosystem"],
		route: "/admin",
		source: "MAINTAINING.md",
	});

	// 2. Live route map from src/routes/
	const routeDescriptions = {
		"/": "Home — start a new chat or continue a conversation.",
		"/chats": "Chats — browse and search past chats by title.",
		"/projects": "Projects — organize chats with shared instructions, files, notes, and linked knowledge bases.",
		"/resources": "Resources — manage models, memory, knowledge bases, skills, connectors, and agent apps.",
		"/tools": "Tools — access schedules, document extraction, and audio transcription.",
		"/tools/schedules": "Schedules — manage recurring chat and agent tasks.",
		"/tools/extraction": "Document extraction — extract text and structured content from uploaded documents.",
		"/tools/transcription": "Transcription — transcribe audio recordings into text.",
		"/settings/application": "Settings › Application — theme, language, palette, instructions, and preferences.",
		"/settings/notifications": "Settings › Notifications — configure push notifications and alerts.",
		"/settings/review-log": "Settings › Review log — view automatic action review history.",
		"/settings/usage": "Settings › Usage — view usage and spending limits.",
		"/code": "Agents — manage paired computers, workspaces, coding-agent sessions, and reviews.",
		"/admin": "Administration — manage deployment-wide connectors, models, and defaults (administrators only).",
	};
	const discoveredRoutes = walkPageRoutes(join(ROOT, "src/routes"));
	const routeLines = discoveredRoutes
		.filter((r) => !r.includes("["))
		.map((r) => `- \`${r}\` — ${routeDescriptions[r] ?? "Application page"}`);

	entries.push({
		id: "src:routes:overview",
		title: "Pages and navigation map",
		section: "Application structure",
		category: "Overview",
		component: "chat",
		audience: "user",
		headings: ["Pages and navigation map"],
		text:
			"Cerea organizes its interface into the following pages (extracted from the application source code):\n\n" +
			routeLines.join("\n") +
			"\n\nUnder `/resources`, switch tabs with `?tab=models`, `?tab=memory`, `?tab=kb`, `?tab=skills`, `?tab=mcp`, or `?tab=agents`.",
		keywords: ["routes", "pages", "navigation", "sidebar", "resources", "settings", "tools", "projects", "code", "admin"],
		route: "/",
		source: "src/routes",
	});

	// 3. Keyboard shortcuts & Spotlight help guide entry
	entries.push({
		id: "src:shortcuts:guide",
		title: "Keyboard shortcuts and quick search",
		section: "Navigation & help",
		category: "Shortcuts",
		component: "chat",
		audience: "user",
		headings: ["Keyboard shortcuts and quick search"],
		text: [
			"- **Command Palette (`⌘K` on macOS, `Ctrl+K` on Windows/Linux)**: jump quickly to any page, chat, project, agent session, or schedule.",
			"- **Interactive Help Guide (`⌘/` on macOS, `Ctrl+/` on Windows/Linux, or `F1`)**: open this Spotlight-style help guide from anywhere in Cerea. You can also click **Help** in the bottom menu or type `/help` in the chat input.",
			"- **Ask AI in Help**: inside the Help Guide, press `Tab` or select **Ask AI** to ask a natural-language question answered by Cerea's available models using this embedded knowledge base.",
			"- **Navigate results**: use `↑` and `↓` to move between results, `Enter` to select or jump to the page, and `Esc` to close.",
		].join("\n"),
		keywords: ["shortcut", "keyboard", "cmd", "ctrl", "help", "spotlight", "f1", "palette", "search", "slash"],
		route: "/",
		source: "src/lib/components/help/HelpSpotlight.svelte",
	});

	// 4. Slash commands extracted from source
	try {
		const slashSrc = readFileSync(join(ROOT, "src/lib/utils/slashCommand.svelte.ts"), "utf8");
		const cmdMatches = [...slashSrc.matchAll(/name:\s*"([^"]+)"/g)].map((m) => `\`/${m[1]}\``);
		const uniqueCmds = [...new Set([...cmdMatches, "`/help`"])];
		entries.push({
			id: "src:slash:commands",
			title: "Slash commands in the chat composer",
			section: "Chat composer",
			category: "Shortcuts",
			component: "chat",
			audience: "user",
			headings: ["Slash commands in the chat composer"],
			text:
				"Typing `/` at the start of the composer opens command suggestions.\n\n" +
				"- `/help [question]` — open the interactive Help Guide in Cerea. If you include a question, it immediately asks Cerea's available model using the embedded help knowledge base.\n" +
				"- Commands available in the agents panel (depending on backend capabilities): " +
				uniqueCmds.join(", ") +
				".\n\nPrefix a message with `//` to send a literal slash.",
			keywords: ["slash", "commands", "help", "compact", "undo", "redo", "model", "mode", "effort", "new"],
			route: "/",
			source: "src/lib/utils/slashCommand.svelte.ts",
		});
	} catch {
		// Skip if file moves
	}

	// 5. Built-in assistant tools extracted from src/lib/server/textGeneration/builtinTools/
	const builtinDir = join(ROOT, "src/lib/server/textGeneration/builtinTools");
	const toolNames = new Set();
	for (const file of readdirSync(builtinDir)) {
		if (!file.endsWith(".ts") || file.endsWith(".spec.ts")) continue;
		const content = readFileSync(join(builtinDir, file), "utf8");
		for (const m of content.matchAll(/export const ([A-Z0-9_]+_TOOL_NAME)\s*=\s*"([^"]+)"/g)) {
			toolNames.add(m[2]);
		}
	}
	const sortedTools = [...toolNames].sort();
	entries.push({
		id: "src:tools:builtin",
		title: "Built-in assistant tools",
		section: "Capabilities",
		category: "Chat",
		component: "chat",
		audience: "user",
		headings: ["Built-in assistant tools"],
		text:
			"Depending on your deployment configuration, model capabilities, and permissions, the assistant can use these built-in tools (extracted from the application source code):\n\n" +
			sortedTools.map((t) => `- \`${t}\``).join("\n") +
			"\n\nUse `search_help` whenever you ask the assistant directly in chat about how Cerea works.",
		keywords: ["tools", "builtin", "capabilities", "search_help", "search_knowledge", "web_search", "execute_code", "artifacts"],
		route: "/",
		source: "src/lib/server/textGeneration/builtinTools",
	});

	// 6. galopin CLI subcommands extracted from agent/main.go
	try {
		const mainGo = readFileSync(join(ROOT, "agent/main.go"), "utf8");
		const cases = [...new Set([...mainGo.matchAll(/case\s+"([a-z][a-z0-9-]+)"/g)].map((m) => m[1]))]
			.filter((c) => !["darwin", "linux", "windows", "amd64", "arm64", "http", "https"].includes(c))
			.sort();
		if (cases.length > 0) {
			entries.push({
				id: "src:galopin:cli",
				title: "galopin CLI subcommands",
				section: "galopin machine agent",
				category: "Agents & galopin",
				component: "galopin",
				audience: "operator",
				headings: ["galopin CLI subcommands"],
				text:
					"Subcommands detected in `agent/main.go`:\n\n" +
					cases.map((c) => `- \`galopin ${c}\``).join("\n") +
					"\n\nSee `agent/README.md` for full flags, pairing, permissions, and service installation.",
				keywords: ["galopin", "cli", "commands", "enroll", "pair", "run", "service", "status", "upgrade"],
				route: "/code",
				source: "agent/main.go",
			});
		}
	} catch {
		// Skip if missing
	}

	// 7. Deploy kit environment variable names extracted from kit/.env.example
	try {
		const envExample = readFileSync(join(ROOT, "kit/.env.example"), "utf8");
		const keys = [
			...new Set(
				envExample
					.split("\n")
					.map((line) => line.replace(/^#\s*/, "").trim())
					.map((line) => /^([A-Z][A-Z0-9_]{2,})=/.exec(line)?.[1])
					.filter(Boolean)
			),
		].sort();
		const chunkSize = 45;
		for (let i = 0; i < keys.length; i += chunkSize) {
			const slice = keys.slice(i, i + chunkSize);
			const part = Math.floor(i / chunkSize) + 1;
			entries.push({
				id: `src:kit:env:${part}`,
				title: `Deploy kit environment variables (part ${part})`,
				section: "kit/.env.example",
				category: "Deploy kit & Pystino",
				component: "kit",
				audience: "operator",
				headings: ["Deploy kit environment variables"],
				text:
					"Variables declared in `kit/.env.example`:\n\n" +
					slice.map((k) => `- \`${k}\``).join("\n"),
				keywords: ["env", "environment", "kit", "config", "pystino", "variables", ...slice.slice(0, 6).map((k) => k.toLowerCase())],
				route: "/admin",
				source: "kit/.env.example",
			});
		}
	} catch {
		// Skip if missing
	}
}

function main() {
	const entries = [];
	const docCount = collectMarkdownChunks(entries);
	const hasProto = collectGalopinProtocolSummary(entries);
	extractSourceEntries(entries);

	const categories = [...new Set(entries.map((e) => e.category))].sort();
	const components = [...new Set(entries.map((e) => e.component))].sort();
	const kb = {
		version: 2,
		generatedAt: new Date().toISOString(),
		stats: {
			documents: docCount + (hasProto ? 1 : 0),
			entries: entries.length,
			categories: categories.length,
			components: components.length,
		},
		categories,
		components,
		entries,
	};

	mkdirSync(dirname(OUT_FILE), { recursive: true });
	writeFileSync(OUT_FILE, JSON.stringify(kb), "utf8");
	const bytes = statSync(OUT_FILE).size;
	console.log(
		`Built ${relative(ROOT, OUT_FILE)}: ${entries.length} entries from ${kb.stats.documents} docs + source metadata (${components.length} components, ${(bytes / 1024).toFixed(1)} KB)`
	);
}

main();
