import js from "@eslint/js";
import globals from "globals";
import prettier from "eslint-config-prettier";
import svelte from "eslint-plugin-svelte";
import tseslint from "typescript-eslint";
import svelteParser from "svelte-eslint-parser";

export default tseslint.config(
	{
		ignores: [
			"**/*.cjs",
			"src/lib/paraglide/",
			"node_modules",
			"build",
			// The pinned @playwright/mcp installed for dev and tests.
			"pwmcp",
			".svelte-kit",
			"package",
			".env",
			".env.*",
			"!.env.example",
			"pnpm-lock.yaml",
			"package-lock.json",
			"yarn.lock",
			// The generated docs build output (mkdocs), like .svelte-kit above.
			"site",
			// The (retired) browser runtime is linted by its own `npm run lint` (prettier and tsc).
			"browser-runtime",
			// pdf.js data files copied from the package (scripts/sync_pdfjs.mjs).
			"static/pdfjs",
			// The desktop app is linted by its own `npm run lint` (prettier and tsc), like the browser runtime.
			"desktop",
			// What the browser extension's tests install.
			"extension/test/.pwmcp",
			"extension/test/results",
		],
	},
	js.configs.recommended,
	...tseslint.configs.recommended,
	...svelte.configs["flat/recommended"],
	prettier,
	...svelte.configs["flat/prettier"],
	{
		languageOptions: {
			ecmaVersion: 2020,
			sourceType: "module",
			// es2020, not es2017: `globalThis` (the machine link's upgrade-handoff
			// symbol, `server.js`/`vite.config.ts`) is an ES2020 global, and a
			// plain-JS file here gets no TypeScript-level global resolution to
			// fall back on.
			globals: { ...globals.browser, ...globals.node, ...globals.es2020 },
			parserOptions: { extraFileExtensions: [".svelte"] },
		},
	},
	{
		// The browser extension (ADR 0149): its service worker and panel have the `chrome` global.
		files: ["extension/**"],
		languageOptions: { globals: { ...globals.webextensions } },
	},
	{
		files: ["**/*.svelte", "**/*.svelte.ts", "**/*.svelte.js"],
		languageOptions: {
			parser: svelteParser,
			parserOptions: { parser: tseslint.parser },
		},
	},
	{
		// ESLint 9 reports unused disable comments by default; the old config did not.
		linterOptions: { reportUnusedDisableDirectives: "off" },
		rules: {
			// Rules that are new in the versions that came with ESLint 9 (typescript-eslint 8,
			// eslint-plugin-svelte 3, ESLint 9 recommended). They are off so that moving to ESLint 9
			// does not change what the linter enforces; turning each on is its own cleanup
			// (the backlog row for the ESLint 9 move lists the violation counts).
			"svelte/no-navigation-without-resolve": "off",
			"svelte/prefer-svelte-reactivity": "off",
			"svelte/require-each-key": "off",
			"svelte/no-useless-children-snippet": "off",
			"svelte/no-useless-mustaches": "off",
			"svelte/no-dom-manipulating": "off",
			"svelte/prefer-writable-derived": "off",
			"@typescript-eslint/no-unused-expressions": "off",
			"@typescript-eslint/ban-ts-comment": "off",
			"no-unused-private-class-members": "off",
			"no-empty": "off",
			"require-yield": "off",
			"@typescript-eslint/no-explicit-any": "error",
			"@typescript-eslint/no-non-null-assertion": "error",
			"@typescript-eslint/no-unused-vars": [
				// prevent variables with a _ prefix from being marked as unused
				"error",
				{
					argsIgnorePattern: "^_",
					// typescript-eslint 8 also checks unused catch bindings; the old config did not.
					caughtErrors: "none",
				},
			],
			"object-shorthand": ["error", "always"],
		},
	}
);
