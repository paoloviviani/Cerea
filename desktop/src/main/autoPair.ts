/**
 * Pairing at first sign-in (ADR 0138, docs/dev/desktop-app.md "Pairing at first sign-in").
 *
 * The app's own galopin is paired with the server a profile was just added for, once, with no
 * second sign-in in another browser and no Approve step:
 *
 * 1. galopin enrols connectors-only with its loopback sign-in (OAuth code with PKCE, `state` and a
 *    one-use listener on 127.0.0.1). With `GALOPIN_NO_BROWSER=1` it opens nothing and prints the
 *    page's address; the app opens that address in the profile's own window session, where the
 *    identity provider already knows the user, so there is normally nothing to click.
 * 2. The app then tells the server, over the profile's signed-in web session, which machine it is
 *    (the id galopin just wrote), and starts galopin. The server no longer needs this to pair a
 *    connectors machine (it pairs itself at its first hello and holds it to connectors only); the
 *    ask still answers `paired` and pairs a row that was waiting from before.
 *
 * What stops a third party from starting this: nothing here can be started from outside. The
 * sign-in address comes from the app's own galopin child and is opened only if it is on the
 * profile's own identity provider and returns to this computer's loopback; the pairing ask rides
 * the user's own session cookie and names the machine id read from this computer's own galopin
 * directory. A coding-agent computer somebody else enrols into the user's account (a device-code
 * phish) still waits for the user's own Confirm.
 */
import { enrollArgs } from "./galopinArgs.ts";

export type AutoPairResult =
	{ ok: true } | { ok: false; why: "signin" | "refused" | "reauth" | "failed"; message: string };

export interface AutoPairDeps {
	/** The profile's server address and its identity provider's origin (from enroll.json, validated when added). */
	address: string;
	idp: string;
	/** `galopin ...` to its end; `onText` sees its output as it comes, `signal` stops it. */
	exec(
		args: string[],
		opts: {
			env: NodeJS.ProcessEnv;
			onText: (text: string) => void;
			signal: AbortSignal;
		}
	): Promise<{ code: number | null; output: string }>;
	/** Shows the sign-in page in the profile's window session; `closed` settles if the user closes it first. */
	openSignIn(url: string): { closed: Promise<void>; close(): void };
	/** The id galopin keeps for this computer, read after it enrolled. */
	machineId(): string | undefined;
	/** Asks the server (signed in as the profile) to let this machine in once. The HTTP status and, when it sent one, its `code`. */
	ask(machineId: string): Promise<{ status: number; code?: string }>;
}

const URL_LINE = /^authorize-url: (\S+)$/m;

/** The sign-in address galopin printed, if it is one the app will open: on the identity provider, returning to loopback. */
export function signInAddress(text: string, idp: string): string | undefined {
	const m = URL_LINE.exec(text);
	if (!m) return undefined;
	try {
		const u = new URL(m[1]);
		if (u.origin !== idp) return undefined;
		const back = new URL(u.searchParams.get("redirect_uri") ?? "");
		if (
			back.protocol !== "http:" ||
			back.hostname !== "127.0.0.1" ||
			back.username ||
			back.password
		)
			return undefined;
		return u.href;
	} catch {
		return undefined;
	}
}

export async function autoPair(d: AutoPairDeps): Promise<AutoPairResult> {
	const stop = new AbortController();
	let page: ReturnType<AutoPairDeps["openSignIn"]> | undefined;
	let opened = false;
	let userClosed = false;
	let seen = "";
	const run = d.exec(enrollArgs(d.address, { agent: false, flow: "loopback" }), {
		env: { GALOPIN_NO_BROWSER: "1" },
		signal: stop.signal,
		onText: (t) => {
			seen += t;
			if (opened || !URL_LINE.test(seen)) return;
			opened = true;
			const url = signInAddress(seen, d.idp);
			if (!url) return stop.abort();
			page = d.openSignIn(url);
			void page.closed.then(() => {
				userClosed = true;
				stop.abort();
			});
		},
	});
	const r = await run;
	if (!userClosed) page?.close();
	if (r.code !== 0) {
		return {
			ok: false,
			why: "signin",
			message: userClosed
				? "Pairing this computer was cancelled."
				: opened && !stop.signal.aborted
					? "This computer could not be paired. Try Pair this computer in the side panel."
					: "Signing in to pair this computer did not work. Try Pair this computer in the side panel.",
		};
	}
	const id = d.machineId();
	if (!id)
		return fail("This computer could not be paired. Try Pair this computer in the side panel.");
	let answer: { status: number; code?: string };
	try {
		answer = await d.ask(id);
	} catch {
		return fail("This computer could not reach the server to finish pairing.");
	}
	if (answer.status === 200) return { ok: true };
	if (answer.status === 404 || answer.status === 403) {
		return {
			ok: false,
			why: "refused",
			message:
				"This server does not let computers connect to it, so this one was not paired. Ask the administrator if that should change.",
		};
	}
	if (answer.status === 401) {
		return {
			ok: false,
			why: "reauth",
			message:
				"Your sign-in on this server is too old to pair this computer. Sign in again, then use Pair this computer.",
		};
	}
	return fail("This computer could not be paired. Try Pair this computer in the side panel.");
}

const fail = (message: string): AutoPairResult => ({ ok: false, why: "failed", message });
