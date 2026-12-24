/** Why a knowledge base refuses a file: a fixed set, apart from the sniffing code that decides. */
import { KNOWLEDGE_ACCEPTED_LABEL } from "#lib/constants/knowledgeRefusals.ts";

export {
	KNOWLEDGE_ACCEPTED_LABEL,
	KNOWLEDGE_REFUSED_MESSAGE,
} from "#lib/constants/knowledgeRefusals.ts";

export const KNOWLEDGE_UTF16_MESSAGE = `Text encoding not supported (UTF-16): save as UTF-8. Accepted: ${KNOWLEDGE_ACCEPTED_LABEL}.`;
