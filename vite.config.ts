import adapterNode from "@sveltejs/adapter-node";
import adapterStatic from "@sveltejs/adapter-static";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import dotenv from "dotenv";
import { execSync } from "child_process";
import { paraglideVitePlugin } from "@inlang/paraglide-js";
import { sveltekit } from "@sveltejs/kit/vite";
import tailwindcss from "@tailwindcss/vite";
import Icons from "unplugin-icons/vite";
import { build } from "esbuild";
import { promises } from "fs";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import { config } from "dotenv";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { resolve } from "path";
import { upgradeAddress } from "./src/lib/server/code/upgradeAddress.ts";

config({ path: "./.env.local" });
config({ path: "./.env" });

// SvelteKit 3 backs `$env/dynamic/*` with variables declared in `src/env.ts`, but Cerea's settings
// are an open set read from the process environment. These shims keep the old contract (see
// src/lib/server/env/dynamicPrivate.ts). A pre-plugin is needed: SvelteKit aliases `$env` to its
// own runtime, which takes precedence over a `resolve.alias` of ours. Tests that `vi.mock` these ids keep working, because the mock
// is registered against the resolved file.
function dynamicEnvShims() {
	const shims: Record<string, string> = {
		"$env/dynamic/private": fileURLToPath(
			new URL("./src/lib/server/env/dynamicPrivate.ts", import.meta.url)
		),
		"$env/dynamic/public": fileURLToPath(
			new URL("./src/lib/server/env/dynamicPublic.ts", import.meta.url)
		),
	};
	return {
		name: "cerea-dynamic-env-shims",
		enforce: "pre" as const,
		resolveId(id: string) {
			if (shims[id]) return shims[id];
			// SvelteKit's `$env` alias has usually rewritten the id by the time this runs.
			const kit = id.match(/[\\/]runtime[\\/]env[\\/]dynamic[\\/](private|public)(?:\.js)?$/);
			return kit ? shims[`$env/dynamic/${kit[1]}`] : undefined;
		},
	};
}

// used to load fonts server side for thumbnail generation
function loadTTFAsArrayBuffer() {
	return {
		name: "load-ttf-as-array-buffer",
		async transform(_src, id) {
			if (id.endsWith(".ttf")) {
				return `export default new Uint8Array([
			${new Uint8Array(await promises.readFile(id))}
		  ]).buffer`;
			}
		},
	};
}

// pdf.js ships its viewer's stylesheet written for a page of its own: `:root` variables (with a
// `color-scheme` that would restyle the whole app) and bare class names such as `.dialog` and
// `.page`. Every rule is nested under `.cerea-pdf`, the viewer's own element, so none of it reaches
// the rest of the app. The file has no @keyframes or @font-face, which could not be nested.
// Two variables must also be on the real `:root`: pdf.js's editors read them with
// getComputedStyle(document.documentElement), and without `--freetext-padding` a text note is
// placed and saved at NaN. Their values come from the stylesheet, so an upgrade follows.
const PDF_ROOT_VARIABLES = ["--freetext-padding", "--outline-width"];

function scopePdfViewerCss() {
	return {
		name: "cerea-scope-pdf-viewer-css",
		enforce: "pre" as const,
		transform(source: string, id: string) {
			if (!id.split("?")[0].endsWith("/pdfjs-dist/legacy/web/pdf_viewer.css")) return null;
			const root = PDF_ROOT_VARIABLES.map((name) => {
				const value = new RegExp(`(?<![\\w-])${name}\\s*:\\s*([^;{}]+)`).exec(source)?.[1];
				if (!value) throw new Error(`pdf_viewer.css no longer declares ${name}`);
				return `\t${name}: ${value.trim()};\n`;
			}).join("");
			return {
				code: `.cerea-pdf {\n${source.replaceAll(":root", "&")}\n}\n:root {\n${root}}\n`,
				map: null,
			};
		},
	};
}

// The client tests run inside `vite dev`, whose SvelteKit handler would answer a request a test
// leaves unstubbed (a component's poll, an <img> pointing at /api/...) with the real app: its hooks
// try the database, and under CI load those requests hang for seconds. They pile up, hold the
// browser's connections to the dev server and starve the module loads and the Playwright mock
// routes behind them, until a test times out or "route.fulfill: The object has been collected" ends
// the run. No client test needs the app server, so /api/* answers 404 at once.
function clientTestNoApiServer() {
	return {
		name: "client-test-no-api-server",
		configureServer(server: {
			middlewares: {
				use: (
					fn: (
						req: { url?: string },
						res: {
							statusCode: number;
							setHeader: (k: string, v: string) => void;
							end: (body: string) => void;
						},
						next: () => void
					) => void
				) => void;
			};
		}) {
			server.middlewares.use((req, res, next) => {
				if (!req.url?.startsWith("/api/")) return next();
				res.statusCode = 404;
				res.setHeader("content-type", "application/json");
				res.end('{"message":"no app server in the client tests"}');
			});
		},
	};
}

// Paraglide's `message-modules` output is one file per message: about 3,100 modules behind
// `#lib/paraglide/messages.js`, and most components import it. Under `vite dev` every client test file
// therefore starts by fetching thousands of modules. That slows each file down and, worse, lets a
// pending Playwright mock route (a `vi.mock` factory that is still resolving) be overtaken by more
// requests than Playwright keeps objects for: "route.fulfill: The object has been collected to
// prevent unbounded heap growth", which ends the whole run. The client tests get the catalogue as
// the single module it is (the runtime and registry stay shared, so locale state is the same).
function clientTestBundledMessages() {
	let bundled: Promise<string> | undefined;
	return {
		name: "client-test-bundled-messages",
		enforce: "pre" as const,
		load(id: string) {
			if (!id.split("?")[0].endsWith("/src/lib/paraglide/messages/_index.js")) return null;
			bundled ??= build({
				entryPoints: [id.split("?")[0]],
				bundle: true,
				write: false,
				format: "esm",
				target: "esnext",
				logLevel: "silent",
				plugins: [
					{
						name: "keep-paraglide-runtime",
						setup(b) {
							b.onResolve({ filter: /^\.\.\/(runtime|registry)\.js$/ }, (args) => ({
								path: args.path,
								external: true,
							}));
						},
					},
				],
			}).then((result) => result.outputFiles[0].text);
			return bundled;
		},
	};
}

// A Node worker thread's script, built to one self-contained CommonJS string at build time:
// `import source from "./x.worker.ts?nodeWorkerSource"` then `new Worker(source, { eval: true })`.
// The server bundle has no separate file for a worker to load, and this needs none.
function nodeWorkerSource() {
	const suffix = "?nodeWorkerSource";
	return {
		name: "node-worker-source",
		enforce: "pre" as const,
		async resolveId(
			this: { resolve: (...a: unknown[]) => Promise<{ id: string } | null> },
			id: string,
			importer?: string
		) {
			if (!id.endsWith(suffix)) return null;
			const resolved = await this.resolve(id.slice(0, -suffix.length), importer, {
				skipSelf: true,
			});
			return resolved ? resolved.id + suffix : null;
		},
		async load(this: { addWatchFile: (f: string) => void }, id: string) {
			if (!id.endsWith(suffix)) return null;
			const file = id.slice(0, -suffix.length);
			this.addWatchFile(file);
			const out = await build({
				metafile: true,
				entryPoints: [file],
				bundle: true,
				write: false,
				platform: "node",
				format: "cjs",
				target: "node22",
				logLevel: "silent",
				minify: true,
				external: ["canvas"],
			});
			// Rebuild in dev when the worker's own file or any module it imports changes.
			for (const input of Object.keys(out.metafile.inputs)) this.addWatchFile(resolve(input));
			return `export default ${JSON.stringify(out.outputFiles[0].text)};`;
		},
	};
}

// `vite dev`'s own http server never sees `server.js` (that file only runs
// the production build's adapter-node output), so the machine link's
// WebSocket upgrade needs the same wiring here — the app still registers its
// upgrade function on the well-known global symbol from `initServer()`
// (SvelteKit's `init` hook runs under `vite dev` too), so this plugin only
// has to forward the raw http.Server's `upgrade` event to it.
function machineLinkDevUpgrade() {
	const MACHINE_UPGRADE = Symbol.for("cerea.machineUpgrade");
	// Vite's own HMR websocket shares this same http.Server and its own
	// `upgrade` listener — every listener sees every upgrade request, so
	// this one must only ever act on its own path and otherwise do
	// nothing, never `socket.destroy()`, or it would take down HMR's
	// upgrade too. The "destroy anything else" rule belongs to production's
	// `server.js`, which has no other websocket sharing its server.
	return {
		name: "machine-link-dev-upgrade",
		configureServer(server) {
			server.httpServer?.on("upgrade", (req, socket, head) => {
				const pathname = upgradeAddress(req.url)?.pathname;
				if (pathname === undefined) {
					socket.destroy();
					return;
				}
				if (
					pathname !== "/api/v2/code/machine" &&
					pathname !== "/api/v2/code/browser" &&
					pathname !== "/api/v2/code/terminal" &&
					pathname !== "/api/v3/terminals/connect" &&
					pathname !== "/api/transcribe/live"
				)
					return;
				const upgradeHandler = (globalThis as Record<symbol, unknown>)[MACHINE_UPGRADE];
				if (typeof upgradeHandler === "function") {
					(upgradeHandler as (req: unknown, socket: unknown, head: unknown) => void)(
						req,
						socket,
						head
					);
				} else {
					socket.destroy();
				}
			});
		},
	};
}
/**
 * Everything the client tests import from node_modules. Left to discovery, Vite finds these
 * while the first test files are already running, re-bundles, and reloads the page under
 * them: under load that surfaced as a mock factory failing to resolve, or a run that never
 * produced a result. Listing them makes the cold start bundle once, before any test.
 */
const clientTestDeps = [
	"svelte",
	"svelte/animate",
	"svelte/attachments",
	"svelte/easing",
	"svelte/internal",
	"svelte/internal/client",
	"svelte/internal/disclose-version",
	"svelte/internal/flags/async",
	"svelte/internal/flags/legacy",
	"svelte/internal/flags/tracing",
	"svelte/legacy",
	"svelte/motion",
	"svelte/reactivity",
	"svelte/reactivity/window",
	"svelte/store",
	"svelte/transition",
	"svelte/events",
	"@codemirror/commands",
	"@codemirror/language",
	"@codemirror/language-data",
	"@codemirror/state",
	"@codemirror/view",
	"@xterm/addon-fit",
	"@xterm/addon-unicode11",
	"@xterm/addon-web-links",
	"@xterm/xterm",
	"pdfjs-dist/legacy/build/pdf.mjs",
	"pdfjs-dist/legacy/web/pdf_viewer.mjs",
	"bits-ui",
	"bson-objectid",
	"devalue",
	"docx-preview",
	"esm-env",
	"fflate",
	"highlight.js/lib/core",
	"highlight.js/lib/languages/bash",
	"highlight.js/lib/languages/c",
	"highlight.js/lib/languages/cpp",
	"highlight.js/lib/languages/csharp",
	"highlight.js/lib/languages/css",
	"highlight.js/lib/languages/go",
	"highlight.js/lib/languages/java",
	"highlight.js/lib/languages/javascript",
	"highlight.js/lib/languages/json",
	"highlight.js/lib/languages/markdown",
	"highlight.js/lib/languages/plaintext",
	"highlight.js/lib/languages/python",
	"highlight.js/lib/languages/rust",
	"highlight.js/lib/languages/scss",
	"highlight.js/lib/languages/shell",
	"highlight.js/lib/languages/sql",
	"highlight.js/lib/languages/typescript",
	"highlight.js/lib/languages/xml",
	"highlight.js/lib/languages/yaml",
	"htmlparser2",
	"isomorphic-dompurify",
	"json5",
	"katex",
	"katex/dist/contrib/mhchem.mjs",
	"marked",
	"pptx-glimpse",
	"remend",
	"superjson",
	"web-haptics",
	"zod",
];

dotenv.config({ path: "./.env.local", override: true });
dotenv.config({ path: "./.env" });

const useStatic = process.env.ADAPTER === "static";

function getCurrentCommitSHA() {
	try {
		return execSync("git rev-parse HEAD").toString();
	} catch (error) {
		console.error("Error getting current commit SHA:", error);

		return "unknown";
	}
}

process.env.PUBLIC_VERSION ??= process.env.npm_package_version;
process.env.PUBLIC_COMMIT_SHA ??= getCurrentCommitSHA();
process.env.PUBLIC_APP_ASSETS ??= "chatui";

export default defineConfig({
	define: {
		// The release version, from package.json at build time: the runtime env of
		// the image does not carry it (PUBLIC_VERSION is only set under `npm run`).
		// The last Cerea version that changed galopin (agent/LAST_CHANGED, kept by
		// scripts/release/galopin-last-changed.sh): what a computer is compared with.
		__APP_BASE__: JSON.stringify(process.env.APP_BASE || ""),
		__GALOPIN_LAST_CHANGED__: JSON.stringify(
			readFileSync(new URL("./agent/LAST_CHANGED", import.meta.url), "utf8").trim()
		),
		__APP_VERSION__: JSON.stringify(
			JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version
		),
	},
	plugins: [
		dynamicEnvShims(),
		// Compiles messages/{locale}.json into typed message functions before anything
		// imports them, in dev and in build. The options live in
		// project.inlang/paraglide.config.ts, shared with the `i18n:*` scripts.
		paraglideVitePlugin({ project: "./project.inlang" }),
		tailwindcss(),
		sveltekit({
			// Consult https://kit.svelte.dev/docs/integrations#preprocessors
			// for more information about preprocessors
			preprocess: vitePreprocess(),

			adapter: useStatic ? adapterStatic({ fallback: "index.html", strict: false }) : adapterNode(),
			paths: { base: process.env.APP_BASE || "", relative: false },
			csrf: {
				// handled in hooks.server.ts, because we can have multiple valid origins
				trustedOrigins: ["*"],
			},
			// An open tab keeps running the client it loaded; polling lets it
			// notice a deploy, and the root layout then makes its next navigation
			// a full load, so fixes reach tabs left open across an upgrade.
			version: { pollInterval: 5 * 60 * 1000 },
		}),
		Icons({ compiler: "svelte" }),
		loadTTFAsArrayBuffer(),
		scopePdfViewerCss(),
		nodeWorkerSource(),
		machineLinkDevUpgrade(),
	],
	// Allow external access via ngrok tunnel host
	server: {
		port: process.env.PORT ? parseInt(process.env.PORT) : 5173,
		// Allow any ngrok-free.app subdomain (dynamic tunnels)
		// See Vite server.allowedHosts: string[] | true
		// Using leading dot matches subdomains per Vite's host check logic
		allowedHosts: ["huggingface.ngrok.io"],
	},
	optimizeDeps: {
		include: ["uuid", "sharp", "clsx"],
	},
	test: {
		coverage: {
			provider: "v8",
			// Report-only: no thresholds until a baseline exists. Once one does, thresholds
			// should only ever ratchet upward.
			reporter: ["text-summary", "html", "json-summary"],
			reportsDirectory: "./coverage",
			include: ["src/**/*.{ts,svelte}"],
			exclude: [
				"src/**/*.{test,spec}.{js,ts}",
				"src/**/__tests__/**",
				"src/**/__fixtures__/**",
				"src/**/*.d.ts",
				// Type-only modules compile away to nothing meaningful.
				"src/lib/types/**",
			],
		},
		// Vitest 5 turns mock clearing on by default; keep the behaviour the suites were written for.
		clearMocks: false,
		projects: [
			{
				// Client-side tests (Svelte components + anything needing real layout/DOM).
				// Runs a real Chromium via Playwright, so `npx playwright install chromium`
				// is a prerequisite. Selected with `--project=client`.
				extends: "./vite.config.ts",
				plugins: [clientTestNoApiServer(), clientTestBundledMessages()],
				optimizeDeps: { include: clientTestDeps },
				test: {
					name: "client",
					browser: {
						enabled: true,
						provider: playwright(),
						// Vitest 5 matches locator text exactly by default; the suites were written for substring matching.
						locators: { exact: false },
						instances: [{ browser: "chromium", headless: true }],
					},
					include: ["src/**/*.svelte.{test,spec}.{js,ts}"],
					exclude: ["src/lib/server/**", "src/**/*.ssr.{test,spec}.{js,ts}"],
					setupFiles: ["./scripts/setups/vitest-setup-client.ts"],
				},
			},
			{
				// SSR tests (Server-side rendering)
				extends: "./vite.config.ts",
				test: {
					name: "ssr",
					environment: "node",
					include: ["src/**/*.ssr.{test,spec}.{js,ts}"],
				},
			},
			{
				// Server-side tests (Node.js utilities)
				extends: "./vite.config.ts",
				test: {
					name: "server",
					environment: "node",
					// Vitest stubs style sheets out, `?raw` ones too; the browser extension's is
					// bundled into the server as text (extensionZip.ts).
					css: { include: [/\/extension\//] },
					include: ["src/**/*.{test,spec}.{js,ts}"],
					exclude: ["src/**/*.svelte.{test,spec}.{js,ts}", "src/**/*.ssr.{test,spec}.{js,ts}"],
					setupFiles: ["./scripts/setups/vitest-setup-server.ts"],
					testTimeout: 30000,
					hookTimeout: 30000,
				},
			},
		],
	},
});
