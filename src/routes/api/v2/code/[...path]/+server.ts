/**
 * Everything under `/api/v2/code/` that no route serves. The panel's forwarder is one route file per
 * resource under `v1/` (ADR 0165); a path none of them matches, a parameter of a shape they never
 * accept (see `src/params/`), and a method a route does not serve all end here, and are answered as
 * the forwarder always answered them: the panel's gates first, then 404 "Not available through this
 * endpoint." (404 rather than 403, since "forbidden" would imply it might with other credentials).
 * Any method but GET, POST, DELETE and HEAD is SvelteKit's own 405.
 */
import { codeFallback } from "#lib/server/code/panel/route.ts";

export const fallback = codeFallback;
