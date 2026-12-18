import { z } from "zod";
import { ANSWER_LIMITS, REQUEST_LIMITS } from "../domain/requests";
import { TEAM_NOTE_MAX, TEAM_PEOPLE_MAX, TEAM_PERSON_MAX } from "../domain/teams";
import { defTool, type HarnessTool } from "../harness-tool";
import { readConversationFor } from "../requests/conversation-read";
import { RECORD_LIMITS, recordConversationFor } from "../requests/conversation-record";
import { tidyRequestsFor } from "../requests/tidy";
import { TIDY_LIMITS } from "../requests/tidy-plan";
import { readTeamRequestsFor } from "../requests/tidy-read";
import { REQUEST_KINDS } from "../domain/requests";
import { fileForAsk } from "../person-state/file-for-ask";

/**
 * A filed conversation's reader's two tools (AFK-14297, part D of
 * AFK-14150's plan): the conversation it was started on, read, and what it
 * gave, recorded once. Each reaches only the conversation afk's server
 * started this session on, so neither takes its id.
 */
export function conversationTools(sessionId: string): HarnessTool[] {
  return [
    defTool(
      "read_conversation",
      "Read the conversation you were started on, a page at a time: the first page gives when and how it was and the teams there with their people and open requests, then the transcript or notes, which are the client's text from people outside afk. Where the transcript goes on past a page, the answer names the `from` to call it with next: read it to its end before you record.",
      { from: z.number().int().min(0).optional().describe("Where in the transcript to read from, as the last page named it; leave it out for the first page") },
      async ({ from }) => await readConversationFor(sessionId, from ?? 0),
    ),
    defTool(
      "record_conversation",
      "Record what the conversation gave, in one call: each answer to an open request, with the words it came from and who said them; each request asked but not answered, as raised; who spoke for each team, by name and role; and what it showed of how a team works, as notes. Name requests by their refs from read_conversation and teams by their names. Where the conversation gave none of these, call it with nothing, which marks it read. Where any part is refused, nothing is recorded and the answer says why.",
      {
        answers: z
          .array(
            z.object({
              request: z.string().min(1).max(40).describe("The request's ref"),
              quote: z.string().min(1).max(ANSWER_LIMITS.words).describe("The words that answer it, quoted from the transcript"),
              said_by: z.string().min(1).max(ANSWER_LIMITS.saidBy).describe("Who said them, with their role where the transcript gives it"),
              fullness: z.enum(["full", "part", "no"]).describe("full where it answers the request whole, part where it answers some of it, no where the team said no"),
            }),
          )
          .max(RECORD_LIMITS.requests)
          .optional()
          .describe("Each open request the conversation answered"),
        raises: z
          .array(
            z.object({
              request: z.string().min(1).max(40).describe("The request's ref"),
              quote: z.string().max(ANSWER_LIMITS.words).optional().describe("What the team said back, quoted, where it said something short of an answer"),
              said_by: z.string().max(ANSWER_LIMITS.saidBy).optional().describe("Who said it"),
            }),
          )
          .max(RECORD_LIMITS.requests)
          .optional()
          .describe("Each open request asked in the conversation and not answered"),
        people: z
          .array(z.object({ team: z.string().min(1).max(TEAM_PERSON_MAX), name: z.string().min(1).max(TEAM_PERSON_MAX), role: z.string().max(TEAM_PERSON_MAX) }))
          .max(TEAM_PEOPLE_MAX)
          .optional()
          .describe("Who spoke for each team, by name and role alone"),
        notes: z
          .array(z.object({ team: z.string().min(1).max(TEAM_PERSON_MAX), text: z.string().min(1).max(TEAM_NOTE_MAX) }))
          .max(RECORD_LIMITS.notes)
          .optional()
          .describe("What the conversation showed of how a team works, a sentence or two each"),
      },
      async (gave) => await recordConversationFor(sessionId, gave),
    ),
  ];
}

/**
 * The same job's two tools in its tidying mode (AFK-14298, part E of
 * AFK-14150's plan): the team's requests it was started to tidy, read, and
 * the tidy, written once. Each reaches only the team afk's server started
 * this session on, so neither takes its id.
 */
export function tidyingTools(sessionId: string): HarnessTool[] {
  return [
    defTool(
      "read_team_requests",
      "Read the open requests of the team you were started to tidy, on every product of its client: each with its ref, product, position, need, why, what we know, any answer in part and the work it unblocks; then the client's requests answered in the last 30 days, to any team, with their answers.",
      {},
      async () => await readTeamRequestsFor(sessionId),
    ),
    defTool(
      "tidy_requests",
      "Tidy the team's open requests, in one call: merge each set of duplicates into the one kept; close each request a document or another request now answers whole, naming where and quoting the words; rewrite each title and need that someone on the team couldn't read cold; and give the order of every request left open. Name requests by their refs from read_team_requests. Where any part is refused, nothing is written and the answer says why.",
      {
        merges: z
          .array(z.object({ keep: z.string().min(1).max(40).describe("The request to keep: the one furthest along"), merge: z.array(z.string().min(1).max(40)).min(1).max(TIDY_LIMITS.requests).describe("The duplicates to merge into it") }))
          .max(TIDY_LIMITS.requests)
          .optional()
          .describe("Each set of requests that ask the team the same thing"),
        answered: z
          .array(
            z.object({
              request: z.string().min(1).max(40).describe("The request's ref"),
              where: z.string().min(1).max(TIDY_LIMITS.where).describe("Where it was answered: a document's id from search_docs, or a request's ref from read_team_requests"),
              words: z.string().min(1).max(ANSWER_LIMITS.words).describe("The words that answer it, quoted from there"),
            }),
          )
          .max(TIDY_LIMITS.requests)
          .optional()
          .describe("Each request answered whole elsewhere since it was filed"),
        rewrites: z
          .array(
            z.object({
              request: z.string().min(1).max(40).describe("The request's ref"),
              title: z.string().min(1).max(REQUEST_LIMITS.title).describe("Its new title"),
              need: z.string().min(1).max(REQUEST_LIMITS.need).describe("Its new need: what we need from the team and why, in their terms"),
            }),
          )
          .max(TIDY_LIMITS.requests)
          .optional()
          .describe("Each request whose title or need is rewritten to read cold"),
        order: z.array(z.string().min(1).max(40)).max(TIDY_LIMITS.requests).optional().describe("Every request left open after the merges and closes, by ref, first first"),
      },
      async (gave) => await tidyRequestsFor(sessionId, gave),
    ),
  ];
}

/**
 * The same job's one tool in its filing mode (AFK-14300, part G of
 * AFK-14150's plan): `file_request`, held to the team and the Ask afk's
 * server started this session for, so it takes neither.
 */
export function filingTools(sessionId: string): HarnessTool[] {
  return [
    defTool(
      "file_request",
      "File the one request you write from the person's words, to the team and for the Ask you were started on, which afk fills. afk's judge reads it first and refuses one that asks for the means rather than the need, that a document or the code already answers, that another team gives, or that is a form their process requires. Where it hands back the team's open requests, join the one that asks the same, or call again with `checked_open: true`.",
      {
        kind: z.enum(REQUEST_KINDS).describe("know: an answer in words. The other: something the team does, which closes once they say it is done"),
        title: z.string().min(1).max(REQUEST_LIMITS.title).describe("The request as a headline someone on that team reads cold, a question or the thing to have done"),
        need: z.string().min(1).max(REQUEST_LIMITS.need).describe("What the work needs from the team, as the outcome, never how they should do it"),
        why: z.string().min(1).max(REQUEST_LIMITS.why).describe("Why the work needs it, and what it can't do until it knows"),
        known: z
          .array(z.object({ line: z.string().min(1).max(REQUEST_LIMITS.knownLine), source: z.string().min(1).max(REQUEST_LIMITS.source).describe("Where it comes from: a document, an earlier answer") }))
          .max(REQUEST_LIMITS.known)
          .describe("What we already know about it, each line with its source"),
        join: z.string().min(1).optional().describe("The ref of one of the team's open requests that already asks the same: the Ask waits on it, and nothing new is filed or judged"),
        checked_open: z.boolean().optional().describe("true once you have read the team's open requests and none asks the same"),
      },
      async (a) => await fileForAsk(sessionId, { kind: a.kind, title: a.title, need: a.need, why: a.why, known: a.known, join: a.join, checkedOpen: a.checked_open }),
    ),
  ];
}
