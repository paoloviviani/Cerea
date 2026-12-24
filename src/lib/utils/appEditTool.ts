/** `tool` on the stored row, and the prefix of the update's `runKey`, of a version an app saved. */
export const APP_EDIT_TOOL = "app_edit";

/**
 * The stored versions an app's save made current: the ones it stored, and earlier ones it saved the
 * bytes of again. A save of what was already current changed nothing.
 */
export const APP_SAVED = {
	$or: [{ tool: APP_EDIT_TOOL }, { appSaves: { $elemMatch: { unchanged: { $ne: true } } } }],
};
