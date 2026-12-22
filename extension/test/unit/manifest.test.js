import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { test } from "node:test";

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const manifest = JSON.parse(read("../../manifest.json"));
const constants = read("../../../src/lib/types/browserExtension.ts");
const constant = (name) => constants.match(new RegExp(`${name} =\\s*"([^"]+)"`))?.[1];

test("the manifest key, the extension ID derived from it and Cerea's constants agree", () => {
	assert.equal(manifest.key, constant("BROWSER_EXTENSION_KEY"));
	const digest = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex");
	const id = [...digest.slice(0, 32)].map((h) => "abcdefghijklmnop"[parseInt(h, 16)]).join("");
	assert.equal(id, constant("BROWSER_EXTENSION_ID"));
});

test("the manifest asks for nothing more than it needs", () => {
	assert.deepEqual(manifest.permissions.sort(), [
		"alarms",
		"debugger",
		"declarativeNetRequestWithHostAccess",
		"sidePanel",
		"storage",
		"tabGroups",
		"tabs",
		"webNavigation",
	]);
	assert.equal(manifest.host_permissions, undefined);
	assert.equal(manifest.content_scripts, undefined);
	assert.equal(manifest.externally_connectable, undefined);
	assert.equal(manifest.web_accessible_resources, undefined);
	assert.match(manifest.content_security_policy.extension_pages, /script-src 'self';/);
	assert.doesNotMatch(manifest.content_security_policy.extension_pages, /unsafe/);
	// Chrome ignores an IPv6 host-source and says so: `url.js` refuses the address instead.
	assert.doesNotMatch(manifest.content_security_policy.extension_pages, /\[/);
});

test("the sign-in step is true whether the sign-in page shows a code or not", () => {
	const wait = read("../../panel.html").split('id="signin-wait"')[1].split("</div>")[0];
	const said = wait.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
	assert.match(said, /If the page asks for a code, enter this one\./);
	assert.match(said, /If it shows a code, check that they match\./);
});

test("every file the manifest and the pages name is there", () => {
	const named = [
		manifest.background.service_worker,
		manifest.side_panel.default_path,
		...Object.values(manifest.icons),
		"panel.css",
		"panel.js",
	];
	for (const file of named)
		assert.ok(fs.existsSync(new URL(`../../${file}`, import.meta.url)), file);
});
