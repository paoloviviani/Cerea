// Installs the pinned @playwright/mcp into ./pwmcp, for dev and tests (`npm run pwmcp:install`).
// One pin only: galopin's package.json and lockfile (agent/internal/pwmcp). The Dockerfile does
// the same for the image.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const target = join(root, "pwmcp");
mkdirSync(target, { recursive: true });
for (const file of ["package.json", "package-lock.json"]) {
	copyFileSync(join(root, "agent/internal/pwmcp", file), join(target, file));
}
execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
	cwd: target,
	stdio: "inherit",
});
