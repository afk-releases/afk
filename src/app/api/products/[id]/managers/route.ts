import { NextResponse } from "next/server";
import { lastUserAnswerAt } from "@/lib/store/bound/decks";
import { journeysAddedOnYes } from "@/lib/store/bound/journeys";
import { roleDocsFor } from "@/lib/store/bound/docs";
import { epicsByIds } from "@/lib/store/bound/epics";
import { getProduct, todosByIds } from "@/lib/store/bound/products";
import { productManagerActivity } from "@/lib/store/bound/sessions";
import { ROLE_JOBS, type RoleJob } from "@/lib/domain/jobs";
import { type ManagerTodoLine, type ManagersPayload, type RoleDoc } from "@/lib/domain/role-pages";
import { ROLE_DOCS, isRoleJob } from "@/lib/domain/sessions";
import { readRoute } from "@/lib/read-memo";
import { readRoadmapMilestones } from "@/lib/roadmap-milestones";
import { epicHref } from "@/lib/session-where";
import { hiddenLine } from "@/lib/hidden-line";
import { seesAll, seesProduct, type Sight } from "@/lib/sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The Managers tab's read (AFK-381), beside the stage's own `/decks`: the
 * product manager's Roadmap (its own document, AFK-374 — never in the tree)
 * and the roadmap's milestones (AFK-12522, `roadmap-milestones.ts`),
 * every other switched-on role's own documents, since the tree excludes them
 * and they are shown nowhere else until each role is reshaped,
 * whether its session is live now, and what it placed on the Roadmap, moved
 * back, filed and did with loose ends since the user last answered a slide.
 *
 * A role's tab names itself (`?role=`, AFK-2566) and is answered only what
 * it draws: the product manager's the Roadmap and what it did since, the
 * ops manager's its documents, any other role's
 * its documents. With no role, as a tab on the release before asks, it is
 * answered the whole payload. Memoised per URL, so each role's answer
 * stands until a table it read is written, and a nudge that finds it
 * unchanged is a 304.
 *
 * What the product manager did since can name work on any product: a todo
 * it filed elsewhere, an epic homed elsewhere that it placed here. Each line
 * carries its product, so the cut after the memo (AFK-3786) keeps a line
 * whole only where the reader sees that product, and says the rest of each
 * section as a count.
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const asked = new URL(req.url).searchParams.get("role");
  const only: RoleJob | null = isRoleJob(asked) ? asked : null;
  const wants = (role: RoleJob) => only === null || only === role;
  // Each read the answer needs starts at once, beside the product's (2.18):
  // a role switched off is left out of what was read.
  const [product, byRole, sinceOf, milestones] = await Promise.all([
    getProduct(id),
    roleDocsFor(id, only ? [only] : ROLE_JOBS),
    wants("product_manager") ? since(id) : null,
    wants("product_manager") ? readRoadmapMilestones(id) : null,
  ]);
  if (!product) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const others = ROLE_JOBS.filter((r) => r !== "product_manager" && product.rolesOn.includes(r) && wants(r));
  const docsOf = (role: RoleJob): RoleDoc[] =>
    (byRole.get(role) ?? []).map((doc) => ({
      id: doc.id,
      title: doc.title,
      content: doc.content,
      updatedAt: doc.updatedAt,
      acceptedAt: doc.acceptedAt,
    }));
  const roadmapTitle = ROLE_DOCS.product_manager[0];
  const roadmap = docsOf("product_manager").find((d) => d.title === roadmapTitle) ?? null;

  const payload: ManagersPayload = {
    roadmap,
    milestones,
    otherRoles: others.map((role) => ({ role, docs: docsOf(role) })),
    since: sinceOf,
  };
  return NextResponse.json(payload);
}, {
  memo: true,
  sight: (body: ManagersPayload, sight) => (body.since ? { ...body, since: sinceFor(body.since, sight) } : body),
});

type Since = NonNullable<ManagersPayload["since"]>;

/**
 * What the product manager did since, as the reader may see it: each
 * section's lines on a product they can't see, or on none the memo could
 * name, said as one line in their place, the count and nothing else, after
 * the lines they see.
 */
function sinceFor(since: Since, sight: Sight): Since {
  if (seesAll(sight)) return since;
  const epics: [string, string] = ["epic", "epics"];
  const todos: [string, string] = ["todo", "todos"];
  return {
    at: since.at,
    placed: cutLines(since.placed, sight, epics, { where: null }),
    movedBack: cutLines(since.movedBack, sight, epics, { why: "", out: false }),
    filed: cutLines(since.filed, sight, todos, {}),
    looseEnds: cutLines(since.looseEnds, sight, todos, { question: "", answer: null, why: null, taken: false }),
    journeysAdded: cutLines(since.journeysAdded, sight, ["journey", "journeys"], {}),
  };
}

function cutLines<L extends ManagerTodoLine>(
  lines: L[],
  sight: Sight,
  noun: [string, string],
  blank: Omit<L, keyof ManagerTodoLine>,
): L[] {
  const shown = lines.filter((l) => l.productId !== undefined && seesProduct(sight, l.productId));
  const n = lines.length - shown.length;
  if (n === 0) return lines;
  const at = lines.filter((l) => !shown.includes(l)).reduce((last, l) => (l.at > last ? l.at : last), "");
  return [...shown, { ...blank, ref: "", title: hiddenLine(n, noun), at, hidden: n } as L];
}

/**
 * What the product manager did since the user last answered a slide, each
 * line's todo or epic read once for all of them.
 */
async function since(productId: string): Promise<NonNullable<ManagersPayload["since"]>> {
  const at = await lastUserAnswerAt(productId);
  const [activity, journeys] = await Promise.all([productManagerActivity(productId, at), journeysAddedOnYes(productId, at)]);
  const todoIds = [
    ...activity.placed.flatMap((p) => (!p.epicId && p.todoId ? [p.todoId] : [])),
    ...activity.movedBack.flatMap((m) => (!m.epicId && m.todoId ? [m.todoId] : [])),
    ...activity.filed.map((r) => r.todoId),
    ...activity.looseEnds.map((l) => l.todoId),
  ];
  const epicIds = [
    ...activity.placed.flatMap((p) => (p.epicId ? [p.epicId] : [])),
    ...activity.movedBack.flatMap((m) => (m.epicId ? [m.epicId] : [])),
  ];
  const [todos, epics] = await Promise.all([todosByIds(todoIds), epicsByIds(epicIds)]);
  const line = (todoId: string, when: string): ManagerTodoLine | null => {
    const todo = todos.get(todoId);
    return todo ? { ref: todo.ref, title: todo.title, at: when, productId: todo.productId } : null;
  };
  const epicLine = (epicId: string, when: string): ManagerTodoLine | null => {
    const epic = epics.get(epicId);
    return epic ? { ref: epic.ref, title: epic.title, at: when, href: epicHref(epic.ref), productId: epic.productId } : null;
  };
  return {
    at,
    placed: activity.placed.flatMap((p) => {
      const base = p.epicId ? epicLine(p.epicId, p.at) : p.todoId ? line(p.todoId, p.at) : null;
      return base ? [{ ...base, where: p.where }] : [];
    }),
    movedBack: activity.movedBack.flatMap((m) => {
      const base = m.epicId
        ? epicLine(m.epicId, m.at)
        : m.todoId
          ? line(m.todoId, m.at)
          : m.name
            ? // A journey's row is this product's; any other row named only by its stored name names no product, and is cut.
              { ref: "", title: m.name, at: m.at, ...(m.journey ? { productId } : {}) }
            : null;
      return base ? [{ ...base, why: m.why, out: m.out }] : [];
    }),
    filed: activity.filed.flatMap((r) => line(r.todoId, r.at) ?? []),
    looseEnds: activity.looseEnds.flatMap((l) => {
      const base = line(l.todoId, l.at);
      return base ? [{ ...base, question: l.question, answer: l.answer, why: l.why, taken: l.taken }] : [];
    }),
    // A journey is this product's own, and its ref opens its page.
    journeysAdded: journeys.map((j) => ({ ref: j.ref, title: j.title, at: j.at, productId })),
  };
}
