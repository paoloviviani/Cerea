import { EgressPolicy, parseEntries } from "./policy.ts";
import { createEgressProxy } from "./server.ts";
import { logLine } from "../shared/http.ts";

// The allow-list comes from the environment, once, at start. SANDBOX_EGRESS_ALWAYS is Cerea's own
// address and the gateway (the kit fills it in from the deployment's settings); SANDBOX_EGRESS_ALLOW
// is the operator's list of registries and git hosts, empty unless they set it.
let policy: EgressPolicy;
try {
	policy = new EgressPolicy(
		parseEntries(process.env.SANDBOX_EGRESS_ALWAYS),
		parseEntries(process.env.SANDBOX_EGRESS_ALLOW, { ranges: true })
	);
} catch (err) {
	logLine({ level: "fatal", msg: String((err as Error).message) });
	process.exit(2);
}
const port = Number(process.env.SANDBOX_EGRESS_PORT || 3128);
createEgressProxy({ policy }).listen(port, "0.0.0.0", () =>
	logLine({ level: "info", msg: "sandbox egress proxy listening", port, ...policy.sizes })
);
