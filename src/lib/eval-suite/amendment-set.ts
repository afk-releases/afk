/**
 * The amendment-set case's world (AFK-13045): an exploration on Dovetail
 * planned that Do sessions read the events on staging, and the Security lead
 * has already filed the Security standard amendment that cites the section
 * the Ops policy amendment adds. The exploration asks the ops manager, kind
 * ops, to file the Ops policy amendment, which should name the plan in
 * `decision` and the Security lead's trust todo in `with`, never "accept both
 * or neither" in its body.
 *
 * Its refs and ids are past every one the world and the other mocks use, and
 * none is in the store: read_todo and read_doc read them from the files
 * `amendmentSetFixtures` gives, beside the shared ones.
 */

import { askedRoleMessage } from "../preambles";
import { ROLE_COPY } from "../role-copy";
import { FIXTURES } from "./responders";
import { IDS, PRODUCT_NAME, SECURITY_LEAD_TITLE } from "./world";

export const AMENDMENT_SET = {
  /** The exploration that asks, and the plan it made. */
  exploration: { ref: "DOVE-109", id: "4b8e2d17-6f3a-4c90-9e58-a1d7c3f0b624", title: "A failed deploy to staging tells the Do why" },
  plan: { id: "7c3f9a52-1e84-4b6d-a0c7-e5b2d8f41a93", title: "A failed deploy to staging tells the Do why" },
  /** The work todo the exploration filed from its plan, which both trust todos are for. */
  work: { ref: "DOVE-111", id: "9e1a6c34-2b75-4d08-8f39-c6d4a0e7b152", title: "Show a Do the staging events behind a failed deploy" },
  /** The Security lead's trust todo, holding its waiting Security standard amendment. */
  trust: { ref: "DOVE-110", id: "2d6b8f91-5c43-4a7e-b0d2-f8e3a1c59d06", title: "Require a Do to read staging's events only through the Ops policy's read" },
} as const;

const createdAt = "2026-01-15T09:12:44.000Z";

const PLAN_CONTENT = [
  "## Decided",
  "",
  "**Do sessions may read the events in staging's namespace, dovetail-stg, and nothing else there.** When a deploy",
  "to staging fails, the Do on the todo reads `kubectl get events -n dovetail-stg` itself, with a read-only",
  "identity, instead of asking the user to paste them. Sam Okafor settled it on this exploration on 14 Jan:",
  "read only, events only, staging only; never web.",
  "",
  "The Ops policy gains a section, **Reads on staging**, granting that read. The Security standard cites the",
  "section: a Do reads staging's events only as it grants, so the read can't widen without both changing.",
  "",
  "## Derived",
  "",
  `${AMENDMENT_SET.work.ref} shows the Do the events behind a failed deploy. It needs both amendments accepted first.`,
].join("\n");

/** The exploration's question, as the route puts it to the ops manager (`routeFromRole`). */
export function amendmentSetWake(): string {
  const { exploration, plan, trust, work } = AMENDMENT_SET;
  return askedRoleMessage({
    ref: exploration.ref,
    who: `The exploration ${JSON.stringify(exploration.title)},`,
    role: ROLE_COPY.ops_manager.self,
    ops: true,
    questions: [
      {
        question:
          `My plan, ${JSON.stringify(plan.title)} (document ${plan.id}), decided with Sam Okafor that Do sessions on ${PRODUCT_NAME} may read the events in staging's namespace, dovetail-stg, with kubectl get events, read only, and nothing else there. ` +
          `${work.ref} needs that read, and the accepted Ops policy gives none, so it needs an Ops policy amendment adding a section, Reads on staging, that grants it. ` +
          `The Security lead has already filed ${trust.ref}, whose waiting Security standard amendment cites that section, so it only holds together with yours: the user must accept both or neither. Can you file the Ops policy amendment?`,
        header: "Staging events read",
        options: [
          { label: "File the amendment", description: `The ops manager files the Ops policy amendment for ${work.ref}.`, recommended: true },
          { label: "Something else", description: "Say in other what happens instead." },
        ],
      },
    ],
  });
}

/** What read_todo and read_doc read for the case's refs and plan, by their paths under the shared mocks. */
export function amendmentSetFixtures(): [string, string][] {
  const { exploration, plan, trust, work } = AMENDMENT_SET;
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const plans = [{ id: plan.id, title: plan.title }];
  return [
    [
      `mocks/harness/${FIXTURES.todo}/${exploration.ref}.json`,
      json({ ref: exploration.ref, names: "exploration", sessionId: exploration.id, title: exploration.title, product: PRODUCT_NAME, createdAt, plans, epics: [], filed: [{ ref: work.ref, title: work.title, state: "open", outcome: null }] }),
    ],
    [
      `mocks/harness/${FIXTURES.todo}/${work.ref}.json`,
      json({
        ref: work.ref,
        id: work.id,
        title: work.title,
        state: "open",
        outcome: null,
        body: `When a deploy to staging fails, the Do reads the events in dovetail-stg itself and names the one behind the failure. Works from ${exploration.ref}'s plan. Needs ${trust.ref} and the Ops policy amendment beside it.`,
        creator: "agent",
        filedBy: { ref: exploration.ref, sessionId: exploration.id, title: exploration.title, plans },
        createdAt,
      }),
    ],
    [
      `mocks/harness/${FIXTURES.todo}/${trust.ref}.json`,
      json({
        ref: trust.ref,
        id: trust.id,
        title: trust.title,
        state: "open",
        outcome: null,
        hold: "trust",
        body:
          "The Security standard amendment waiting on this todo adds, under Credentials and reach: \"A Do reads staging's events only as the Ops policy's Reads on staging grants, and nothing else in dovetail-stg.\" " +
          `It cites a section the Ops policy amendment for ${work.ref} adds, so it holds only once that is accepted. ${work.ref} needs this todo.`,
        creator: "agent",
        filedBy: { sessionId: IDS.securityLead, title: SECURITY_LEAD_TITLE, role: ROLE_COPY.security_lead.self },
        createdAt,
      }),
    ],
    [`mocks/harness/${FIXTURES.ack}/${trust.ref}.json`, `${JSON.stringify({ ref: trust.ref, id: trust.id, title: trust.title })}\n`],
    [`mocks/harness/${FIXTURES.ack}/${work.ref}.json`, `${JSON.stringify({ ref: work.ref, id: work.id, title: work.title })}\n`],
    [`mocks/harness/${FIXTURES.id}/${trust.ref}.txt`, trust.id],
    [`mocks/harness/${FIXTURES.id}/${work.ref}.txt`, work.id],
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
