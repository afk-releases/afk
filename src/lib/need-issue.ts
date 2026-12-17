import { isConnectionTool, TOOLS } from "./connections/types";
import type { ListedTodo, NeedIssue } from "./domain/todos";

/** A linked todo's issue as the pane draws it, before its replies are read (AFK-2656): under Needs, and on a request raised in a tracker (AFK-14295). */
export function needIssue(t: Pick<ListedTodo, "issue">): NeedIssue {
  const issue = t.issue!;
  return {
    key: issue.key,
    url: issue.restricted ? null : issue.url,
    tool: isConnectionTool(issue.tool) ? TOOLS[issue.tool].name : issue.tool,
    raw: issue.raw ?? null,
    movedAt: issue.movedAt ?? null,
    restricted: issue.restricted,
    gone: issue.gone?.why ?? null,
    replies: [],
  };
}
