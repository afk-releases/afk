import { ROLE_LABEL, type SessionJob } from "./domain/jobs";

/**
 * The words for a job's model and effort dials (AFK-12463), which the Models
 * card on Settings and a `job_dial` click op's pane both read, so a value
 * and where it comes from read the same on each. Nothing here reads the
 * store.
 */

/** Where a dial's value came from, as `model-dials.ts` reports a rung's source. */
export interface DialSource {
  level: "all" | "client" | "product" | "role";
  name: string;
  base: boolean;
}

/** What the Models card calls each job's row. */
export const MODELS_ROW_LABEL: Record<SessionJob, string> = {
  explore: "Explore",
  architecture: "Codebase pass",
  ux: "UX pass",
  verify: "Verify",
  product_manager: ROLE_LABEL.product_manager,
  ux_manager: ROLE_LABEL.ux_manager,
  tech_lead: ROLE_LABEL.tech_lead,
  ops_manager: ROLE_LABEL.ops_manager,
  security_lead: ROLE_LABEL.security_lead,
  delivery_lead: ROLE_LABEL.delivery_lead,
  architect: ROLE_LABEL.architect,
  click_op: "Click op driver",
  go_ahead: "Go-ahead check",
  conversation: "Conversation",
  do: "Do",
};

/**
 * Who a job is in a sentence, written out by hand so a job added later fails
 * the typecheck until it has words, and so a role keeps its capitals: "the
 * UX manager", "the Security lead", "every Do".
 */
export const JOB_WHO: Record<SessionJob, string> = {
  explore: "every exploration",
  architecture: "every codebase pass",
  ux: "every UX pass",
  verify: "every Verify",
  product_manager: "the product manager",
  ux_manager: "the UX manager",
  tech_lead: "the tech lead",
  ops_manager: "the ops manager",
  security_lead: "the Security lead",
  delivery_lead: "the Delivery lead",
  architect: "the architect",
  click_op: "every click op driver",
  go_ahead: "every go-ahead check",
  conversation: "every conversation afk reads",
  do: "every Do",
};

/**
 * Where a value comes from, said from the level it is read at, as a row's
 * marker after its dot: its own base is "from base", a wider level is named,
 * and a role with nothing set anywhere is on "a role's default".
 */
export function dialSourceWords(source: DialSource | null, at: "all" | "client" | "product"): string | undefined {
  if (!source) return undefined;
  if (source.level === "role") return "a role's default";
  if (source.level === at && source.base) return "from base";
  return `from ${source.name}`;
}

/** A value and its source in a row: "Max · from All clients". */
export function dialRow(value: string, source: DialSource | null, at: "all" | "client" | "product"): string {
  const from = dialSourceWords(source, at);
  return from ? `${value} · ${from}` : value;
}

/**
 * What follows a value in a sentence: " from All clients", or ", a role's
 * default", which takes its comma here; nothing where it has no source.
 */
export function dialSourceTail(source: DialSource | null, at: "all" | "client" | "product"): string {
  const from = dialSourceWords(source, at);
  if (!from) return "";
  return source?.level === "role" ? `, ${from}` : ` ${from}`;
}
