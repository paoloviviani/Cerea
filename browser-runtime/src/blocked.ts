/**
 * Says, truthfully, when the page the task is on refuses or degrades an anonymous automated
 * browser: Google's "unusual traffic" page, a captcha frame, Cloudflare's "Just a moment..." check,
 * an HTTP 403 or 429 on the page itself. Some sites (Google services, airlines, shops) do this to
 * every browser that is not signed in; accepting the site's cookies or signing in to it in the desktop browser panel, or
 * taking over, is the user's to do, so the result carries a short hint for the model to pass on.
 *
 * Read-only by design. Nothing here clicks, solves, waits out or works around anything, and it does
 * not change how the browser presents itself: no webdriver flag, user agent, client hints, scripts
 * or `window.chrome` are touched, here or anywhere in the runtime.
 */
import type { Blocked } from "./contract.ts";

/** What is read off the page (inside the page, see `pageFacts`) or off its main response. */
export interface PageFacts {
	url: string;
	title: string;
	/** The `src` of every iframe, lower-cased. */
	frameSrcs: string[];
	/** A reCAPTCHA or hCaptcha widget is on the page (their own markers, with or without a frame). */
	captchaMarker: boolean;
	/** Cloudflare's challenge page markers (`cf-chl`, `#challenge-form`, `#cf-challenge-running`...). */
	cloudflareMarker: boolean;
	/** The status of the page's own (main document) response, when known. */
	status?: number;
}

const HINTS = {
	captcha:
		"This page asks for a human check (a captcha). Cerea does not solve it. Suggest that the user accepts the site's cookies or signs in to the site in the desktop browser panel, or takes over.",
	"unusual-traffic":
		"Google shows its 'unusual traffic' page: it blocks anonymous automated browsers. Suggest that the user accepts Google's cookies or signs in to Google in the desktop browser panel, or takes over.",
	interstitial:
		"The site shows a security check ('Just a moment...') before the page. Suggest that the user completes it in the desktop browser panel, or accepts the site's cookies or signs in to the site there, or takes over.",
	"http-403":
		"The site refused the page (HTTP 403). Some sites block anonymous automated browsers: suggest that the user accepts the site's cookies or signs in to the site in the desktop browser panel, or takes over.",
	"http-429":
		"The site says there were too many requests (HTTP 429). Suggest waiting before trying again, or that the user accepts the site's cookies or signs in to the site in the desktop browser panel, or takes over.",
} as const;

export type BlockedKind = keyof typeof HINTS;

const blocked = (kind: BlockedKind): Blocked => ({ kind, hint: HINTS[kind] });

const GOOGLE_HOST = /(^|\.)google\.[a-z]{2,3}(\.[a-z]{2})?$/;
const CAPTCHA_FRAME = /google\.com\/recaptcha|recaptcha\.net|hcaptcha\.com/;

/** Decides from the facts. The order matters: a Cloudflare check is served as a 403, and says more. */
export function classifyBlocked(f: PageFacts): Blocked | undefined {
	let host = "";
	let path = "";
	try {
		const u = new URL(f.url);
		host = u.hostname.toLowerCase();
		path = u.pathname;
	} catch {
		// not an address: only the status can say anything
	}
	// Google's block page lives at /sorry/ on its own hosts.
	if (GOOGLE_HOST.test(host) && /^\/sorry(\/|$)/.test(path)) return blocked("unusual-traffic");
	if (f.frameSrcs.some((src) => CAPTCHA_FRAME.test(src)) || f.captchaMarker) {
		return blocked("captcha");
	}
	if (f.cloudflareMarker || /^just a moment/i.test(f.title.trim())) return blocked("interstitial");
	if (f.status === 429) return blocked("http-429");
	if (f.status === 403) return blocked("http-403");
	return undefined;
}

/** Runs inside the page: what `classifyBlocked` needs from it. Reads only. */
export function pageFacts(): Omit<PageFacts, "status"> {
	const frames = Array.from(document.querySelectorAll("iframe"))
		.filter((f) => !f.closest(".grecaptcha-badge"))
		.map((f) => (f.getAttribute("src") ?? "").toLowerCase());
	return {
		url: location.href,
		title: document.title,
		frameSrcs: frames,
		captchaMarker: !!document.querySelector(".g-recaptcha, #recaptcha, .h-captcha"),
		cloudflareMarker:
			!!document.querySelector(
				"#cf-challenge-running, #challenge-form, #challenge-stage, #cf-chl-widget, [id^='cf-chl']"
			) || /\bcf-chl|__cf_chl/.test(document.documentElement.outerHTML.slice(0, 20000)),
	};
}

/** The line the model reads in a snapshot, beside `challenge:`. */
export const blockedLine = (b: Blocked): string => `blocked: ${b.kind} (${b.hint})`;
