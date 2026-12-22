/** What the sub-agent is told when it is moved: it carries on from where it stopped. */
export const MOVED_NOTE =
	"[You were moved to the background: nobody waits for your answer now. Carry on from where you stopped, finish the task, then give your final answer.]";

/** The note `compactThread` leaves where it dropped the oldest rounds. */
export const COMPACTED_NOTE =
	"[Earlier steps of this task were left out to keep the thread short.]";

/** How the loop words a call it did not run because the run had made all the calls it may. */
export const CALL_LIMIT_PREFIX = "Not run: the limit on tool calls was reached.";

/** Stands where the loop cut the middle out of a long tool result (`makeTruncator`). */
export const TRUNCATED_MARK = "\n...(truncated)...\n";
/** How `compactThread` starts what it says after cutting an earlier result short. */
export const COMPACTED_RESULT_MARK = "\n…(";
