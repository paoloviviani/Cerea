/**
 * Compares the committed OpenAPI document with a released one for what oasdiff does not see:
 * the events of streams, and the contract's revision. Run by `scripts/api-compat.sh`.
 *
 *   vite-node scripts/check-api-events.ts <released.json> <current.json>
 */
import { readFileSync } from "node:fs";
import {
	breakingEventChanges,
	breakingMustFail,
	revisionProblem,
	type ApiDocument,
} from "../src/lib/api/v3/eventCompat";

const [released, current] = process.argv
	.slice(-2)
	.map((file) => JSON.parse(readFileSync(file, "utf8")) as ApiDocument);

const mustFail = breakingMustFail(released, current);
const breaking = breakingEventChanges(released, current);
for (const change of breaking) console.log(`::${mustFail ? "error" : "warning"}::${change}`);
if (!breaking.length) console.log("Stream events: no breaking change.");

const revision = revisionProblem(released, current);
if (revision) console.log(`::error::${revision}`);

if (revision || (mustFail && breaking.length)) process.exit(1);
