/**
 * The question card's caps, below `questions.ts` and `withdraw-questions.ts`,
 * so neither loads the other for them (AFK-5217). Where each sits, and why,
 * is in `questions.ts`'s header; it re-exports them.
 */

export const QUESTION_MAX = 800;
export const HEADER_MAX = 20;
export const OPTION_LABEL_MAX = 100;
export const OPTION_DESCRIPTION_MAX = 1000;
/** A draft's body: room for a todo's body, short of a document. */
export const DRAFT_BODY_MAX = 20000;
/** A hand's `why` and `tried`, each: a sentence or two, as `file_ask`'s are. */
export const HAND_TEXT_MAX = 600;
