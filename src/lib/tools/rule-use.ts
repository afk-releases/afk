import { z } from "zod";
import { policyDocsFor } from "../store/bound/docs";
import { docVersionAt } from "../store/bound/doc-versions";
import { findingsCiting } from "../store/bound/verifications";
import { PASS_LAST_AT_FIELD } from "../domain/sessions";
import { RULE_USE_DEFAULT_DAYS, RULE_USE_PASS, ruleUse, titlesOf } from "../rule-use";
import { requireProduct } from "./product";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * The rule-use read (AFK-3348), for whom a pass ends on it: the tech lead and
 * the UX manager, and the codebase and UX passes. Its own product only: the
 * policy is found by title on that product, and only that product's Verify
 * rounds are counted, so no input names another.
 */
export function ruleUseTools(productId: string): HarnessTool[] {
  return [
    defTool(
      "read_rule_use",
      "Read which rules of one of your product's policies the Verifies of this product's changes cited, since a day: the policy's sections (the core and the parts, each part with the globs that pull it in, or the `##` headings where there are no parts), and under each section the rules (the headings under it). For each section and rule: how many Verify findings cited it, when the newest of them ended, and the todos of the newest three. Beside them, `uncited`: every rule no finding cited (a section counts as one where it contains none); `unstated`: every rule (a heading at ### or deeper) that doesn't open with its statement, a blockquote first under its heading saying what it requires, which is what a Verify is quoted of a rule that has one; `longStatements`: every rule whose statement holds more than one sentence, in the policy's order; `ruleless`: every section with no rule heading, which a Verify is quoted whole until its rules get headings and statements; and `unmatched`: the findings that name the policy but cite none of the policy headings, each with the numbers it wrote that match no heading; and `numbersUnmatched`: each number any finding wrote that matches no heading, counted as a heading is, most cited first. A finding cites a heading by number (`2.11`, `rule 2.11`, `§2.11`, `§2 rule 11`, `section 3`, `1.1's Public gate`) where the policy is numbered, or by name: in quotes or emphasis, a quotation that opens with a heading's whole text, or, where the policy isn't numbered, a rule heading's whole text of three words or more written bare, where in `Section › Rule` only the rule counts. It counts toward every heading it cites. Each section and rule also carries `length`, its text now in characters (a section's with its rules, a rule's to the next heading), and `grew`, how many characters it gained since the policy as it stood at `since` (`new` where it had no heading of that number, or of that text where it has no number), read against `grownFrom`: the newest version at or before `since`, or the first version, `first`, where `since` comes before it. A rule with a statement also carries `statementLength`, the statement now in characters, `statementGrew`, what it gained since then (from none where the rule had none), and `sentences`, how many sentences it holds. Each section also carries `proseLength`, its prose now in characters: what sits between its heading and its first rule, its `Applies to:` and `Record:` lines left out; and `proseGrew`, what that gained since then. A Verify is quoted only each section's heading and each rule's heading and statement, never a section's prose or its record line, so a requirement kept in prose goes unread. That is what keeping a rule costs; no limit is set. Read it at the end of a pass: each rule no Verify cited gets a decision, with the reason, in the pass's closing, each unstated rule gets its statement, each statement in `longStatements` is trimmed to one sentence of what the rule requires, the rest moved into the rule's body, a rule that grew is read for evidence that belongs in the record its section links, and a section whose prose holds a requirement, or that is in `ruleless`, has it moved into a rule with its statement.",
      {
        policy: z.string().min(1).describe("The policy's title, e.g. Verification standard or UX standard"),
        since: z.string().datetime({ offset: true }).optional().describe("An instant to count from. By default the last pass of the policy's owner, as the product records it (the codebase pass for the Verification standard, the UX pass for the UX standard), or 30 days ago where there was none"),
      },
      async (args) => {
        const product = await requireProduct(productId);
        const titles = titlesOf(args.policy).map((t) => t.toLowerCase());
        const policy = (await policyDocsFor(productId)).find((p) => titles.includes(p.title.toLowerCase()));
        if (!policy) throw new Error(`${product.name} has no policy titled ${args.policy}`);
        const pass = RULE_USE_PASS[policy.title.toLowerCase()];
        const lastPass = pass ? product[PASS_LAST_AT_FIELD[pass]] : null;
        const since = args.since ?? lastPass ?? new Date(Date.now() - RULE_USE_DEFAULT_DAYS * 86_400_000).toISOString();
        const passName = pass === "architecture" ? "codebase pass" : "UX pass";
        const from = args.since ? "given" : lastPass ? `the last ${passName}` : `${RULE_USE_DEFAULT_DAYS} days ago${pass ? `, with no ${passName} recorded` : ""}`;
        const findings = await findingsCiting(productId, titlesOf(policy.title), since);
        const then = await docVersionAt(policy.id, since);
        const grown = then && { version: then.version, at: then.at, first: then.first, content: then.content };
        return JSON.stringify({ ...ruleUse(policy, since, findings, grown), sinceIs: from });
      },
    ),
  ];
}
