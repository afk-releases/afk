import { notFound } from "next/navigation";
import SessionScreen from "@/components/SessionScreen";
import type { BackParent } from "@/components/BackControl";
import { currentDeckForProduct, listSlidesForDeck } from "@/lib/store/bound/decks";
import { getSession } from "@/lib/store/bound/sessions";
import { holdsOpenKickOff } from "@/lib/domain/demo-deck";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { isRoleJob, ROLE_TAB } from "@/lib/domain/sessions";
import { pageHref, type ManagerPage } from "@/lib/scope";
import { sessionScope } from "@/lib/scope-server";
import { whereFor } from "@/lib/session-where";
import { sessionMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/sessions/[id]">) {
  return sessionMetadata((await props.params).id);
}

/**
 * A session on its own page (AFK-831), whichever it is: a Do, an exploration
 * or a role's session. It was a resolver onto the session's attachment page
 * (AFK-148); now that page is where a session also opens in place, and this
 * is where it opens alone — a Do's link, a push that names one, a ⌘-click.
 *
 * The owner is read here, server-side, so the switcher moves to it and the
 * header can say where the session belongs. `?doc=` is read by the page
 * itself: a `doc:` link to a document an exploration owns lands here
 * (`docOwnerHref`, AFK-156) and opens it in the transcript's place.
 */
export default async function SessionPage(props: PageProps<"/sessions/[id]">) {
  const { id } = await props.params;
  const session = await getSession(id);
  if (!session) notFound();
  const [scope, where] = await Promise.all([sessionScope(session), whereFor(session)]);
  const role = session.altitude === "product" && isRoleJob(session.job) ? session.job : null;

  // Where its back goes when it was arrived at cold (AFK-984): a Do's todo
  // selected in its product's Todos, a role's manager page, an exploration
  // selected on Explorations at its scope; Overview at All where its owner is
  // gone.
  let parent: BackParent = { href: "/", label: "Overview" };
  if (role && scope?.kind === "product") parent = { href: pageHref(ROLE_TAB[role] as ManagerPage, scope), label: ROLE_LABEL[role] };
  else if (session.altitude === "todo") {
    if (where.ref && scope?.kind === "product")
      parent = { href: `${pageHref("todos", scope)}/${encodeURIComponent(where.ref)}`, label: "Todos" };
  } else if (scope) parent = { href: `${pageHref("explorations", scope)}?session=${encodeURIComponent(session.id)}`, label: "Explorations" };

  // Only the product manager session preparing or presenting the open
  // kick-off opens beside the stage (AFK-12512), read once at load.
  const stage = await holdsKickOff(role, session.attachId, session.id);

  // A Do is spoken of by its todo; an exploration and a role's wake by its own.
  const todo = session.altitude === "todo";
  return (
    <SessionScreen
      key={session.id}
      sessionId={session.id}
      scope={scope}
      parent={parent}
      refId={todo ? where.ref : session.ref}
      todo={todo}
      title={todo && where.title !== "unknown" ? where.title : session.title}
      stageProductId={stage ? session.attachId : null}
    />
  );
}

/** Whether a product manager session prepares or presents its product's open kick-off, as the stage's slides count it. */
async function holdsKickOff(role: string | null, productId: string, sessionId: string): Promise<boolean> {
  if (role !== "product_manager") return false;
  const deck = await currentDeckForProduct(productId);
  if (!deck) return false;
  const slides = (await listSlidesForDeck(deck.id)).filter((s) => s.outcome !== "waiting").length;
  return holdsOpenKickOff(deck, slides, sessionId);
}
