/** Why a knowledge base refuses a file: a fixed set, apart from the sniffing code that decides. */
export const KNOWLEDGE_ACCEPTED_LABEL =
	"PDF, Word, Excel, PowerPoint, OpenDocument, e-books and text files";

export const KNOWLEDGE_REFUSED_MESSAGE =
	"Images, archives and other binary files can't be added to a knowledge base. " +
	`Accepted: ${KNOWLEDGE_ACCEPTED_LABEL}.`;

export const KNOWLEDGE_UTF16_MESSAGE = `Text encoding not supported (UTF-16): save as UTF-8. Accepted: ${KNOWLEDGE_ACCEPTED_LABEL}.`;
