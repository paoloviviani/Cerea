/*
 * Setup for the `client` (real-browser) workspace.
 *
 * The stylesheet is load-bearing: without it Tailwind size utilities are inert, so anything
 * asserting layout or computed style silently measures an unconstrained element.
 *
 * The one `/me` answer a page load shares is forgotten after each test, which stands in its own.
 *
 * `appMocks` is imported for its `vi.mock` side effects, which stand in for the `$app/*` modules.
 */
import { afterEach } from "vitest";
import "../../src/styles/main.css";
import "../../src/lib/components/__tests__/appMocks";

// Imported only then: an import here would come before a test file's own mocks.
afterEach(async () => (await import("../../src/lib/utils/meAnswer")).forgetMeAnswer());
