import { refuse } from "./refusal.ts";

/** Longest provider id the models and modes routes will compare. */
const MAX_PROVIDER_ID = 200;

/** The provider a `v1/providers/<id>/(modes|models)` path names. The rest param arrives decoded, so
 * `%40`, `%2F` and `%3A` reach here as `@`, `/` and `:`. The id must be exactly one of this device's
 * registered backends; anything else is a 404 and never reaches the machine. */
export function providerEngine(
	device: { backends: Array<{ id: string }> },
	provider: string
): string {
	if (provider.length > MAX_PROVIDER_ID)
		refuse(404, "not_found", "This machine has no such engine.");
	if (!device.backends.some((backend) => backend.id === provider)) {
		refuse(404, "not_found", `This machine has no engine ${provider}.`);
	}
	return provider;
}
