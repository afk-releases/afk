import { countPlaceholders, placeholdersIn } from "../redaction-mark";
import { redactText, redactValue, type Rules } from "../redaction";
import type { CutRow, HistoryResult } from "./query";

/**
 * query_history's rows as the redaction rules now read them (AFK-994): every
 * string in every row, and a row cut short as the JSON text it is. What the
 * store holds is never rewritten; a rule added later reaches old rows at
 * their next read. `redacted` counts the placeholders in what is returned,
 * the runner's and this read's together.
 *
 * It takes out what a row says, not what a statement could make of it: a
 * secret reversed, split or encoded in SQL comes back as the statement made
 * it. The rule that no session looks for a credential in history stands.
 */
export function redactHistory(result: HistoryResult, rules: Rules): HistoryResult & { redacted: number } {
  let redacted = 0;
  const rows = result.rows.map((row): unknown[] | CutRow => {
    if (Array.isArray(row)) {
      const out = redactValue(row, rules).value;
      redacted += countPlaceholders(out);
      return out;
    }
    const json = redactText(row.json, rules).text;
    redacted += placeholdersIn(json);
    return { ...row, json };
  });
  return { ...result, rows, redacted };
}
