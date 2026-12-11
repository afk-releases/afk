import type { Actor } from "./domain/jobs";

/**
 * What a question card's footer says to one reader, and whether its options
 * press (AFK-13842, the plan's part H): the words the UX manager wrote
 * (AFK-13827), with the row AFK-13763 gave for a question that names someone
 * else. The answer routes decide who may answer (`answerRefusal` in
 * `owners.ts`); this says so before a press, from the same facts.
 */
export interface QuestionFooter {
  /** The words, or null where the reader is its owner, or anyone while it is unowned: nothing new. */
  line: string | null;
  /** Whether its options don't press, since a press would be refused. */
  locked: boolean;
  /** Whose face the line shows beside it, where it names one. */
  person: Actor | null;
}

/** What the footer is worked out from: the reader, the work, and the question. */
export interface FooterFacts {
  /** The reader's person id; null where the page doesn't know it. */
  you: string | null;
  /** Whether the reader steers at the session's scope: a Viewer doesn't. */
  steers: boolean;
  owner: Actor | null;
  /** The work's ref, as the footer names it. */
  ref: string | null;
  /** The person the question names, where it names one. */
  to?: Actor | null;
  /** Asked live, rather than stored. */
  live: boolean;
  /** Who is in the session's turn, by person id. */
  inTurn: readonly string[];
}

const NOTHING_NEW: QuestionFooter = { line: null, locked: false, person: null };

export function questionFooter(f: FooterFacts): QuestionFooter {
  if (!f.steers) return { line: "You can read this session, not answer it.", locked: true, person: null };
  const owner = f.owner;
  const work = f.ref ?? "this work";
  if (namedReader(f)) return forYou(owner, work);
  if (!owner || owner.id === f.you) return NOTHING_NEW;
  return othersWork(f, owner, work);
}

/** A steerer reading a question on someone else's work: asked of another person, or naming nobody. */
function othersWork(f: FooterFacts, owner: Actor, work: string): QuestionFooter {
  if (f.to) return { line: `Asked of ${f.to.name}. ${owner.name} owns ${work}, and either can answer.`, locked: true, person: f.to };
  return inTurnOrWaiting(f, owner, work);
}

/** Whether the reader is the person the question names, and not its owner, who reads it as their own. */
function namedReader(f: FooterFacts): boolean {
  const named = !!f.to && f.you === f.to.id;
  return named && f.owner?.id !== f.you;
}

/** The person a question names, reading it on someone's work or on unowned work. */
function forYou(owner: Actor | null, work: string): QuestionFooter {
  return { line: owner ? `For you, from ${owner.name}'s ${work}.` : `For you, on ${work}.`, locked: false, person: owner };
}

/** A steerer reading a question naming nobody on someone else's work: theirs to answer while asked live in their turn. */
function inTurnOrWaiting(f: FooterFacts, owner: Actor, work: string): QuestionFooter {
  const inTurn = f.live && !!f.you && f.inTurn.includes(f.you);
  if (inTurn) return { line: `${owner.name} owns ${work}. You can answer, and the answer is recorded as yours.`, locked: false, person: owner };
  return { line: `Waiting on ${owner.name}, who owns ${work}.`, locked: true, person: owner };
}
