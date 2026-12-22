/**
 * Writes the public API's OpenAPI 3.1 document to `docs/api/openapi-v3.json`, from the entries in
 * `src/lib/api/v3/` (ADR 0169, section 2). The file is committed; a spec fails when it differs
 * from what the code generates.
 *
 *   npm run api-schema
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOpenApi } from "../src/lib/api/v3/document";
import { ENDPOINTS } from "../src/lib/api/v3/registry";

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), "../docs/api/openapi-v3.json");

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(buildOpenApi(ENDPOINTS), null, "\t") + "\n");
console.log(`${ENDPOINTS.length} endpoints -> ${OUT}`);
