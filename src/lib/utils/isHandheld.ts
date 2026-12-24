import { isIos } from "./pushClient";

/**
 * A phone or a tablet, which cannot load a browser extension. From the user agent, not the window
 * width: a narrow window on a computer can still install one. An iPad that calls itself a Mac is
 * recognised by its touch points.
 */
export function isHandheld(env: { userAgent: string; maxTouchPoints: number }): boolean {
	return /Android/i.test(env.userAgent) || isIos(env);
}
