import type { Caller } from "../reach";
import { AGREEMENT_DEFAULTS, type AgreementTerms, type agreementInForce } from "../working-agreement";

type AgreementInForce = ReturnType<typeof agreementInForce>;
import type { IssueDraft } from "../connections/types";

/**
 * Filing upstream (AFK-2655, U8 of AFK-2418's plan): every write afk makes
 * in the tools of an unmanaged product's team — an issue (`add_todo`), a comment
 * on one of afk's issues (`comment_on_issue`), closing one as won't do
 * (`close_todo`, AFK-9058, which carries no words and so skips the judge),
 * a wiki page (`create_doc` with `wiki`) — passes four gates, in order, and the first refusal ends it:
 *
 * 1. **reach**, in code: only a session that may write to the product under
 *    `reach.ts`, and never one of afk's own, which read every client's work
 *    under the shared hub's terms but write into the tools of no client's team;
 * 2. **the terms**, in code: the Working agreement in force (accepted, and
 *    not paused by the team), and its block read against the connections
 *    and the caps;
 * 3. **the judge**, a one-shot call with no tools that reads the write
 *    against the agreement's four sections (`judge.ts`);
 * 4. **the adapter**, the tool itself.
 *
 * Each refusal names its gate and the field or section, so the session can
 * rewrite, batch, or ask the product's ops manager. This module is the two
 * gates in code and the footer, pure, so a test reads them with no store.
 */

export type UpstreamGate = "reach" | "terms" | "judge" | "adapter";

/** What a write is: an issue filed, a comment on afk's own issue, closing afk's own issue, or a page in the wiki. */
export type UpstreamWrite = "issue" | "comment" | "close" | "page";

const WROTE: Record<UpstreamWrite, string> = {
  issue: "Nothing was filed.",
  comment: "Nothing was commented.",
  close: "Nothing was closed, in the tracker or here.",
  page: "No page was written.",
};
const MAY_HAVE: Record<UpstreamWrite, string> = {
  issue: "It may have been filed, so don't file it again.",
  comment: "It may have been posted, so don't post it again.",
  close: "It may have been closed in the tracker: the linked todo stays open here, and closes as won't do once the issue sweep reads it closed.",
  page: "The page may have been written, so look before writing it again.",
};

/** A refusal at one gate, naming the field or section where there is one. */
export class UpstreamRefused extends Error {
  constructor(
    readonly gate: UpstreamGate,
    readonly at: string | null,
    readonly why: string,
    readonly write: UpstreamWrite,
    /** The tool didn't say whether it wrote (a timeout, a 5xx): it may have, so the words never say nothing was. */
    readonly unknown = false,
  ) {
    super(`${unknown ? "Unknown at" : "Refused at"} ${GATE_WORD[gate]}${at ? ` (${at})` : ""}: ${why} ${unknown ? MAY_HAVE[write] : WROTE[write]}`);
    this.name = "UpstreamRefused";
  }
}

const GATE_WORD: Record<UpstreamGate, string> = { reach: "the reach gate", terms: "the terms", judge: "the judge", adapter: "the adapter" };

/** How a session that may not write asks instead: the product's ops manager, by a cross-product question. */
function askOps(productName: string): string {
  return `Put it to ${productName}'s ops manager instead, as a cross-product question: ask_questions naming product "${productName}", kind ops.`;
}

/**
 * The reach gate: why this caller may not write to the product, or null.
 * A call with no session behind it is refused, since afk records which
 * session wrote; afk's own sessions are refused whatever `mayEdit`'s
 * platform branch would allow, and so is a session the product's client
 * keeps apart, or another client's without an editing grant.
 */
export function reachGate(caller: Caller, product: { id: string; name: string }): string | null {
  if (caller.kind === "anyone") return `a write into the tools of ${product.name}'s team is made by a session, which afk records, and this call has none.`;
  if (caller.platform) return `afk's own sessions write nothing into the tools of a client's team. ${askOps(product.name)}`;
  if (!caller.edit.has(product.id)) {
    return `this session may not write to ${product.name}: it is another client's, or a sibling's whose client keeps its products apart, and no grant lets this product edit it. ${askOps(product.name)}`;
  }
  return null;
}

/** What the terms gate reads: the agreement as it stands, the connections, and the counts its caps hold. */
export interface TermsInput {
  productName: string;
  /** The parsed block, or null where there is no agreement or its block doesn't read. */
  terms: AgreementTerms | null;
  /** Whether the agreement is in force, as `workingAgreementInForce` decides it: accepted, and not paused by the team. */
  inForce: AgreementInForce;
  tracker: boolean;
  wiki: boolean;
  /** afk's linked todos on the product: still open, and filed in the last seven days. */
  counts: { open: number; lastWeek: number };
  /** The role filing, where it is one of the product's own: its entry in `roles` licenses it. */
  role?: "architect" | "security_lead" | "tech_lead" | null;
}

/** The terms gate: the field that refuses this write, and why, or null. */
export function termsGate(write: UpstreamWrite, t: TermsInput): { at: string; why: string } | null {
  if (!t.inForce.inForce) {
    if (t.inForce.why === "paused") {
      const label = t.terms?.stop.label ?? AGREEMENT_DEFAULTS.stop.label;
      return { at: "stop.label", why: `${t.productName}'s team paused afk with the label ${label}, so afk writes nothing in its tools until they take it off.` };
    }
    if (t.inForce.why === "none") return { at: "the agreement", why: `${t.productName} has no accepted Working agreement yet, so afk writes nothing in the tools its team keeps until it has one.` };
    return { at: "the agreement", why: `${t.productName}'s Working agreement isn't accepted yet, so afk writes nothing in the tools its team keeps until it is.` };
  }
  if (!t.terms) return { at: "the agreement", why: `${t.productName}'s Working agreement has no terms afk can read, so afk writes nothing in the tools its team keeps.` };
  if (t.role && !t.terms.roles[t.role]) {
    return { at: `roles.${t.role}`, why: `the agreement doesn't name this role on, so what it finds is not filed in the tools of ${t.productName}'s team.` };
  }
  if (write === "page") {
    if (!t.terms.wiki) return { at: "wiki", why: `the agreement names no wiki parent, so afk writes no pages for ${t.productName}'s team.` };
    if (!t.wiki) return { at: "wiki", why: `${t.productName} has no wiki connection.` };
    return null;
  }
  if (!t.tracker) return { at: "tracker", why: `${t.productName} has no tracker connection.` };
  if (write === "comment" || write === "close") return null;
  return capGate(t.productName, t.terms, t.counts);
}

/**
 * The agreement's caps on new issues, read against afk's linked todos on the
 * product: the terms gate's last check, and again under the claim a filing
 * takes before the tracker is called, so two filings at once can't both
 * take the last place.
 */
export function capGate(productName: string, terms: AgreementTerms, counts: { open: number; lastWeek: number }): { at: string; why: string } | null {
  const t = { productName, counts };
  const v = terms.volume;
  if (t.counts.open >= v.openAtOnce) {
    return { at: "volume.open_at_once", why: `${t.counts.open} of afk's issues for ${t.productName}'s team are open, the most the agreement allows at once. Add this to one of them with comment_on_issue, or wait for one to close.` };
  }
  // A weekly digest gathers what afk would file into one issue a week.
  const perWeek = v.digest === "weekly" ? 1 : v.newPerWeek;
  if (t.counts.lastWeek >= perWeek) {
    return {
      at: v.digest === "weekly" ? "volume.digest" : "volume.new_per_week",
      why: `afk has filed ${t.counts.lastWeek} issue${t.counts.lastWeek === 1 ? "" : "s"} for ${t.productName}'s team in the last seven days, the most the agreement allows${v.digest === "weekly" ? " with a weekly digest" : ""}. Add this to one of them with comment_on_issue, or file it once the week has turned.`,
    };
  }
  return null;
}

/**
 * The tracker's own fields for an issue, from the agreement's terms: its
 * issue type, its labels, every required field, and the confidential
 * route's level where it goes that way. The session never sets them.
 */
export function issueFields(terms: AgreementTerms, confidential: boolean): Record<string, string> {
  const fields: Record<string, string> = {};
  if (terms.tracker.issueType) fields.issue_type = terms.tracker.issueType;
  for (const [k, v] of Object.entries(terms.tracker.required)) fields[k] = v.join(", ");
  if (terms.tracker.labels.length) fields.labels = terms.tracker.labels.join(", ");
  if (confidential && terms.tracker.confidential) fields.security = terms.tracker.confidential;
  return fields;
}

/** What the footer names: the team it is filed for, the managed product, the work that needs the issue where there is one, and how to pause afk. */
export interface FooterInput {
  /** The team that runs the product it is filed in (AFK-14305); null where it names none. */
  team: string | null;
  /** The managed product whose work needs it. */
  product: string;
  work: { ref: string; title: string } | null;
  stopLabel: string;
}

/**
 * The footer on every issue afk files (board 4 of AFK-2418's design): an
 * agent filed it, for the team (AFK-14305); the managed product and the
 * work that needs it; afk reads every reply; how to pause afk. It names no
 * person (Decided 4), since ownership in afk changes hands and some work has
 * none.
 */
export function issueFooter(f: FooterInput): string {
  const work = f.work ? `, and this is for its work ${f.work.ref}, *${f.work.title}*` : "";
  return [
    "---",
    "",
    `${filedLine(f.team)} afk builds ${f.product}${work}.`,
    "",
    `afk reads every reply here. It answers what it can, and passes the rest to the people working on ${f.product}. To pause afk's filings, add the label \`${f.stopLabel}\` to any of its issues.`,
  ].join("\n");
}

/** The footer's first words: an agent filed it, for the team where the product names one. */
function filedLine(team: string | null): string {
  return team ? `**Filed by afk, an agent, not a person, for ${team}.**` : "**Filed by afk, an agent, not a person.**";
}

/** The issue as afk files it: the session's title and body, the footer, and the terms' fields. */
export function issueDraft(title: string, body: string, footer: string, fields: Record<string, string>): IssueDraft {
  return { title: title.trim(), body: `${body.trim()}\n\n${footer}`, fields };
}
