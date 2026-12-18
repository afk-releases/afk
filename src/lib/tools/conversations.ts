import { z } from "zod";
import { ANSWER_LIMITS } from "../domain/requests";
import { TEAM_NOTE_MAX, TEAM_PEOPLE_MAX, TEAM_PERSON_MAX } from "../domain/teams";
import { defTool, type HarnessTool } from "../harness-tool";
import { readConversationFor } from "../requests/conversation-read";
import { RECORD_LIMITS, recordConversationFor } from "../requests/conversation-record";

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
