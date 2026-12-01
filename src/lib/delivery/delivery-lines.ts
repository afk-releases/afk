import { AFK_PROMOTION_JOB } from "../afk-jobs";
import type { DeliveryRule } from "../ops-schedule-types";

/*
 * The Ops policy's `deliver:` and `rollback:` lines, parsed (AFK-2036): what
 * a line allows, which the delivery gate (`gate.ts`) trusts. A leaf that
 * `.afk/guardrails.yaml` lists beside the gate, so a change here is held as
 * the gate is, and reading a policy (`ops-schedule.ts`) loads none of the
 * gate (AFK-11079).
 */

/** The word a `deliver:` line names afk's promotion by. */
export const AFK_DELIVERER_WORD = "afk";

/** `stg by do, ops_manager` or `prd by ops_manager, ask` → a rule, or why it isn't one. */
export function parseDeliveryRule(text: string): DeliveryRule | string {
  const m = /^([a-z0-9][a-z0-9._-]*)\s+by\s+(.+)$/i.exec(text.trim());
  if (!m) return "a delivery rule is `<target> by <job>[, <job>…][, ask | , ask-destructive | , ask-data | , ask-security]`";
  const words = m[2].split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
  const ask = words.includes("ask");
  const askDestructive = words.includes("ask-destructive");
  const askData = words.includes("ask-data");
  const askSecurity = words.includes("ask-security");
  if (ask && askDestructive) return `${m[1]}: \`ask\` already reserves every delivery, so \`ask-destructive\` says nothing beside it`;
  if (askData && (ask || askDestructive)) return `${m[1]}: \`ask-data\` reserves only what staging didn't prove and what deletes data, so it stands alone, without \`${ask ? "ask" : "ask-destructive"}\` beside it`;
  // AFK-9443: the Security lead's verdict on every delivery, in place of the user's card; nothing else on the line says who is asked.
  if (askSecurity && (ask || askDestructive || askData)) {
    return `${m[1]}: \`ask-security\` puts every delivery to the Security lead's verdict, so it stands alone, without \`${ask ? "ask" : askDestructive ? "ask-destructive" : "ask-data"}\` beside it`;
  }
  const named = words.filter((w) => w !== "ask" && w !== "ask-destructive" && w !== "ask-data" && w !== "ask-security");
  if (named.length === 0) return `${m[1]}: name at least one job that may start a delivery`;
  const bad = named.find((j) => !/^[a-z_]+$/.test(j));
  if (bad) return `${m[1]}: "${bad}" is not a session job (do, ops_manager, product_manager…) or \`afk\``;
  // afk's own records, never a word on a line: `afk` names afk's promotion (AFK-9440), and afk's rollback is the `rollback:` line's.
  if (named.includes(AFK_PROMOTION_JOB)) return `${m[1]}: "${AFK_PROMOTION_JOB}" is how afk's promotion is recorded; the line names it as \`afk\``;
  const jobs = named.map((j) => (j === AFK_DELIVERER_WORD ? AFK_PROMOTION_JOB : j));
  return { target: m[1], jobs, ask, askDestructive, ...(askData ? { askData } : {}), ...(askSecurity ? { askSecurity } : {}), text: text.trim() };
}

/** `hub` → the target a `rollback:` line licenses afk to roll back by itself on a watch breach, or why it isn't one. */
export function parseRollbackLine(text: string): { target: string } | string {
  const t = text.trim();
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(t)) return "a rollback line is `rollback: <target>`: afk delivers that target the version it ran before, by itself, on a breach in its watch";
  return { target: t };
}
