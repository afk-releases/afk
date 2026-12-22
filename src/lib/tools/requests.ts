import { z } from "zod";
import { REQUEST_KINDS, REQUEST_LIMITS } from "../domain/requests";
import { fileRequest } from "../requests/file";
import { defTool, type HarnessTool } from "../harness-tool";
import { voiceOf } from "./voice";

/**
 * `file_request` (AFK-14295): a session asks a team outside afk for what
 * its work needs, through the request judge. It writes the request, never
 * the message: whoever holds the team's relationship raises it.
 */
/** "AFK-1 waits", "AFK-1, AFK-2 wait": the waiting work, and its verb. */
const waits = (work: string[]): string => `${work.join(", ")} ${work.length === 1 ? "waits" : "wait"}`;

export function fileRequestTool(sessionId?: string | null, ownProductId?: string): HarnessTool {
  return defTool(
    "file_request",
    "File a request to a team outside afk that your work waits on: what it needs from them, to know or to have done, and why. The request is a todo on the list of the product the first work you name is on, and each work you name needs it, so it waits until the team answers. You write the request, never the message: whoever holds that team's relationship raises it with them, and afk never contacts the team itself, but where `about` names a product the team runs that has a tracker, the request goes into that tracker as add_todo files an issue there, and filing it raises it. Before it files, it hands back the team's open requests: add your work to one that already asks the same with `join`, or call again with `checked_open: true`. afk's judge reads each request and refuses one that asks for the means rather than the need, that a document or the code already answers, that another team gives, or that is a form their process requires, which is an Ask. Search the documents and the code first, and put what you found in `known`. A team afk doesn't know is refused: propose it with ask_questions' `teams` for a person to add, never add it yourself.",
    {
      team: z.string().min(1).max(200).describe("The team's name, as the client's Teams page names it"),
      kind: z.enum(REQUEST_KINDS).describe("know: an answer in words. The other: something the team does, which closes once they say it is done"),
      title: z.string().min(1).max(REQUEST_LIMITS.title).describe("The request as a headline someone on that team reads cold, a question or the thing to have done"),
      need: z.string().min(1).max(REQUEST_LIMITS.need).describe("What the work needs from the team, as the outcome, never how they should do it"),
      why: z.string().min(1).max(REQUEST_LIMITS.why).describe("Why the work needs it, and what it can't do until it knows"),
      known: z
        .array(z.object({ line: z.string().min(1).max(REQUEST_LIMITS.knownLine), source: z.string().min(1).max(REQUEST_LIMITS.source).describe("Where it comes from: a document, a path in a repo, an earlier answer") }))
        .max(REQUEST_LIMITS.known)
        .describe("What we already know about it, each line with its source"),
      for: z.array(z.string().min(1)).min(1).max(REQUEST_LIMITS.for).describe("The refs of the open work that waits on the request: it sits on the list of the first one's product"),
      needed_by: z
        .object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), source: z.string().min(1).max(REQUEST_LIMITS.source).describe("Where the team set it") })
        .optional()
        .describe("Only a hard date the team itself set, YYYY-MM-DD, with where they set it; otherwise leave it out, and the date comes from when the waiting work is due to start"),
      about: z.string().min(1).optional().describe("The product the request is about, by name or slug, where it is one the team runs"),
      join: z.string().min(1).optional().describe("The ref of one of the team's open requests that already asks the same: your work is added to what it unblocks, and nothing new is filed or judged"),
      checked_open: z.boolean().optional().describe("true once you have read the team's open requests and none asks the same"),
    },
    async (a) => {
      const filed = await fileRequest({
        team: a.team,
        kind: a.kind,
        title: a.title,
        need: a.need,
        why: a.why,
        known: a.known,
        for: a.for,
        neededBy: a.needed_by,
        about: a.about,
        join: a.join,
        checkedOpen: a.checked_open,
        sessionId,
        ownProductId,
      });
      const voice = voiceOf([{ text: a.title }, { text: a.need }, { text: a.why }], "todo");
      if (filed.filed) {
        return JSON.stringify({
          filed: true,
          ref: filed.request.ref,
          team: filed.team,
          unblocks: filed.work,
          ...(filed.raised ? { raised: { in: filed.raised.key, url: filed.raised.url, linked: filed.raised.ref } } : {}),
          next: filed.raised
            ? `${filed.request.ref} went into the team's tracker as ${filed.raised.key}; ${waits(filed.work)} on it now, and it closes when the issue does.`
            : `${filed.request.ref} waits for whoever holds the relationship with ${filed.team} to raise it; ${waits(filed.work)} on it now.`,
          ...voice,
        });
      }
      if ("joined" in filed) {
        return JSON.stringify({ filed: false, joined: filed.joined.ref, team: filed.team, unblocks: filed.work, next: `${waits(filed.work)} on ${filed.joined.ref} now too; nothing new was filed.` });
      }
      return JSON.stringify({
        filed: false,
        team: filed.team,
        open: filed.open,
        next: `Nothing was filed: ${filed.team} has open requests. Where one asks what yours does, call again with \`join\` naming it; otherwise call again with \`checked_open: true\`.`,
      });
    },
  );
}
