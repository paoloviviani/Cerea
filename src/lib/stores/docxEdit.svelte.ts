/**
 * Where the Word editor in the artifact panel tells the rest of the page about itself:
 * whether it is open, whether it holds changes that are not saved, and, when the user tries
 * to leave with changes (close the panel, step to another version), the action that waits for
 * their answer in the discard dialog.
 */
class DocxEditStore {
	editing = $state(false);
	dirty = $state(false);
	/** The action a discard answer lets through; set while the dialog is up. */
	pendingLeave = $state<(() => void) | null>(null);

	/** Run `leave` now, or after the user agrees to discard unsaved changes. */
	leave(leave: () => void): void {
		if (this.editing && this.dirty) this.pendingLeave = leave;
		else leave();
	}

	reset(): void {
		this.editing = false;
		this.dirty = false;
		this.pendingLeave = null;
	}
}

export const docxEdit = new DocxEditStore();
