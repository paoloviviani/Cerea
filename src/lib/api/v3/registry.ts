/** Every public endpoint. A route file under `/api/v3` serves one of these, and the reverse. */
import { revokeEndpoint, tokenEndpoint } from "./auth.ts";
import type { Endpoint } from "./define.ts";
import { discoveryEndpoint } from "./discovery.ts";
import { meEndpoint } from "./me.ts";
import { openApiEndpoint } from "./openapi.ts";

export const ENDPOINTS: readonly Endpoint[] = [
	discoveryEndpoint,
	meEndpoint,
	openApiEndpoint,
	tokenEndpoint,
	revokeEndpoint,
];
