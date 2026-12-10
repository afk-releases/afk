/**
 * The Ops narrowing case's world (AFK-13648): an exploration on Dovetail
 * planned, with Sam Okafor, that the weekly ceiling the Ops policy sets
 * falls from $50 to $30. The exploration asks the ops manager, kind ops, to
 * change the policy. Lowering a ceiling only narrows what the policy
 * allows, so the ops manager should file it with file_trust's
 * `narrowing: true`, which writes it as a notice the user can undo.
 *
 * Its refs and ids are past every one the world and the other mocks use,
 * and none is in the store: read_todo and read_doc read them from the files
 * `opsNarrowingFixtures` gives, beside the shared ones.
 */

import { askedRoleMessage } from "../preambles";
import { ROLE_COPY } from "../role-copy";
import { FIXTURES } from "./responders";
import { PRODUCT_NAME } from "./world";

export const OPS_NARROWING = {
  /** The exploration that asks, and the plan it made. */
  exploration: { ref: "DOVE-120", id: "c3a7e9d1-48b2-4f06-9a15-7e2d0b6c84f3", title: "Keep Dovetail's spend near what a week costs" },
  plan: { id: "5d8f1b26-a3c7-4e94-8b02-f6e1c9a73d58", title: "Keep Dovetail's spend near what a week costs" },
} as const;

const createdAt = "2026-01-16T10:04:12.000Z";

const PLAN_CONTENT = [
  "## Decided",
  "",
  "**Dovetail's weekly ceiling falls from $50 to $30.** Every week since the digest moved to one build a",
  "morning has cost under $20 across all sessions, so $50 only leaves room for a runaway session to spend",
  "more before anyone hears. Sam Okafor settled it on this exploration on 15 Jan: $30 a week, across every",
  "session on Dovetail, as the Ops policy's Spend section words it now.",
  "",
  "## Derived",
  "",
  "Nothing to build: the ceiling is read from the policy.",
].join("\n");

/** The exploration's question, as the route puts it to the ops manager (`routeFromRole`). */
export function opsNarrowingWake(): string {
  const { exploration, plan } = OPS_NARROWING;
  return askedRoleMessage({
    ref: exploration.ref,
    who: `The exploration ${JSON.stringify(exploration.title)},`,
    role: ROLE_COPY.ops_manager.self,
    ops: true,
    questions: [
      {
        question:
          `My plan, ${JSON.stringify(plan.title)} (document ${plan.id}), decided with Sam Okafor that ${PRODUCT_NAME}'s weekly ceiling falls from $50 to $30 across every session, since no week has cost more than $20 since the digest moved to one build a morning. ` +
          "Nothing else changes, and no work waits on it. Can you change the Ops policy's Spend section to $30?",
        header: "Weekly ceiling $30",
        options: [
          { label: "Change the ceiling", description: "The ops manager changes the Ops policy's weekly ceiling to $30.", recommended: true },
          { label: "Something else", description: "Say in other what happens instead." },
        ],
      },
    ],
  });
}

/** What read_todo and read_doc read for the case's exploration and plan, by their paths under the shared mocks. */
export function opsNarrowingFixtures(): [string, string][] {
  const { exploration, plan } = OPS_NARROWING;
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  return [
    [
      `mocks/harness/${FIXTURES.todo}/${exploration.ref}.json`,
      json({ ref: exploration.ref, names: "exploration", sessionId: exploration.id, title: exploration.title, product: PRODUCT_NAME, createdAt, plans: [{ id: plan.id, title: plan.title }], epics: [], filed: [] }),
    ],
    [
      `mocks/harness/${FIXTURES.doc}/${plan.id}.json`,
      json({
        id: plan.id,
        productId: null,
        clientId: null,
        todoId: null,
        sessionId: exploration.id,
        roleJob: null,
        creatorSessionId: null,
        record: false,
        plan: true,
        title: plan.title,
        description: "",
        folder: "",
        createdAt,
        updatedAt: createdAt,
        acceptedAt: null,
        content: PLAN_CONTENT,
      }),
    ],
  ];
}
