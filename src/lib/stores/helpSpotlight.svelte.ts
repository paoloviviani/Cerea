/**
 * Shared state for Cerea's interactive Spotlight-style Help Guide.
 *
 * Triggered from three places:
 *   1. Keyboard shortcut (`⌘/` / `Ctrl+/` or `F1`)
 *   2. Bottom sidebar menu Help button (`NavMenu.svelte`)
 *   3. Chat interaction (`/help` or `/help <question>` in `ChatInput.svelte`)
 */
class HelpSpotlightState {
	open = $state(false);
	initialQuery = $state("");
	autoAsk = $state(false);
	seq = $state(0);

	show(options: { query?: string; autoAsk?: boolean } = {}) {
		this.initialQuery = options.query ?? "";
		this.autoAsk = options.autoAsk ?? false;
		this.seq += 1;
		this.open = true;
	}

	hide() {
		this.open = false;
	}

	toggle() {
		if (this.open) this.hide();
		else this.show();
	}
}

export const helpSpotlight = new HelpSpotlightState();
