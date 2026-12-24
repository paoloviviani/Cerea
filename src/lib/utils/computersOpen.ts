/** Whether the sidebar's Computers branch is open, remembered per browser. Closed by default. */
export const COMPUTERS_OPEN_KEY = "nav.computers.open";

export function readComputersOpen(storage: Pick<Storage, "getItem"> | undefined): boolean {
	try {
		return storage?.getItem(COMPUTERS_OPEN_KEY) === "true";
	} catch {
		return false;
	}
}

export function writeComputersOpen(
	storage: Pick<Storage, "setItem"> | undefined,
	open: boolean
): void {
	try {
		storage?.setItem(COMPUTERS_OPEN_KEY, String(open));
	} catch {
		// Storage full or blocked: the branch still works, it just forgets.
	}
}
