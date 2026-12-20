import { NextResponse } from "next/server";
import { readRoute } from "@/lib/read-memo";
import { releasesNow, releasesSeenBy, waitingJson } from "@/lib/releases-read";
import { releasesReadBy } from "@/lib/releases-reader";
import { openedShown, releaseTodosNow, versionsNow, versionsOpenedNow, versionsSeenBy } from "@/lib/versions-read";
import { adminAll, type Sight } from "@/lib/sight";
import { isWaiting, versionsPage, versionsShowAsked, versionsShownAsked, type ReleasesPayload, type ReleasesWaiting, type ReleaseTodos, type VersionsPayload } from "@/lib/domain/releases";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };
type Body = ReleasesPayload | VersionsPayload | ReleaseTodos | ReleasesWaiting | { error: string };

/**
 * Releases at product scope. Bare, each thing the product releases, by
 * place, with what waits to move between them and its gates
 * (`releases-read.ts`, AFK-1659): what Overview's Releases card, a todo's
 * journey and a version's gates read. With `?versions=1`, each group's
 * versions and how far each has climbed (`versions-read.ts`, AFK-5513):
 * the newest `VERSIONS_PAGE` under the chip `show` names, or as many pages
 * as `shown` asks for, with each chip's count in the window and how many
 * older ones follow (AFK-9410), each group's next release and the todos
 * of its newest moving release (AFK-12339); with `&todos=<key>` as well,
 * one release's todos, or a next release's by `next:<group>`, from what the
 * kept list holds; with `&v=<commit>`, the list with the release the
 * commit resolves to opened (`opened`) and the page cut to hold it. It
 * writes nothing. Whose approval a gate waits on is read for the person
 * asking: theirs to one of the product's Production approvers, the group's
 * to anyone else (AFK-14586). afk's own release row,
 * and the release train's group and its versions, go only to an Admin at
 * All clients (`releasesSeenBy`, `versionsSeenBy`, AFK-1723). While the
 * first reading after a boot is under way each answers that it is still
 * being read, within a few seconds, never a 404 (AFK-5438): as a 200 only
 * to a page that asks with `SAYS_READING`, and to any other as a 503, which
 * a tab on the release before passes over rather than drawing. Where that
 * first reading failed, it answers when afk reads it again in the same way,
 * marked failed for route timings, to a page that asks with `unread=say`
 * as well, and to any other as still being read (`waitingJson`, AFK-8806).
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const q = new URL(req.url).searchParams;
  // A tab on the release before, with its version drawer open, asks `?version=`, and reads not found as the version gone; this goes once a release has served Releases with no drawer (AFK-12340).
  if (q.get("version") !== null) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (q.get("versions")) return versionsAnswer(id, q);
  const payload = await releasesNow(id);
  if (!payload) return NextResponse.json({ error: "not found" }, { status: 404 });
  // Whose approval, for every reader, a machine's included, which the sight's cut below never reads (AFK-14586).
  return waitingJson(await releasesReadBy(payload, req), q);
}, {
  sight: (body: Body, sight) => {
    if ("error" in body || isWaiting(body)) return body;
    if ("view" in body) return versionsSight(body, sight);
    return releasesSeenBy(body, sight);
  },
});

/** `?versions=1`: the list, a release's todos (`todos`), or the list with a commit's release opened (`v`). */
async function versionsAnswer(id: string, q: URLSearchParams) {
  const todos = q.get("todos");
  const v = q.get("v");
  const answer = todos !== null ? await releaseTodosNow(id, todos.trim()) : v !== null ? await versionsOpenedNow(id, v.trim().toLowerCase()) : await versionsNow(id);
  if (!answer) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (isWaiting(answer) || answer.view === "todos") return waitingJson(answer, q);
  // A page of each group's versions under the chip asked for, `VERSIONS_PAGE` at a time (AFK-9410), as many as hold a release `?v=` opened (AFK-12339).
  const show = versionsShowAsked(q.get("show"));
  return waitingJson(versionsPage(answer, show, openedShown(answer, show, versionsShownAsked(q.get("shown")))), q);
}

/** The versions read as one person may see it: a release of the train's group, its todos and a release `?v=` opened in it only for an Admin at All clients. */
function versionsSight(body: VersionsPayload | ReleaseTodos, sight: Sight): Body {
  if (body.view === "todos") return body.train && !adminAll(sight) ? { error: "not found" } : body;
  const seen = versionsSeenBy(body, sight);
  return body.opened && !seen.opened ? { error: "not found" } : seen;
}
