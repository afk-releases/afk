/**
 * Which documents are a product's policies (AFK-1742), by title, and a
 * policy as the store hands it back. Apart from `policies.ts` so the store
 * reads them without loading what matches a policy's globs, which reaches
 * the public guard and, through it, the store itself (AFK-3345).
 */

import { QUALITY_REFERENCE_TITLE, QUALITY_REGISTER_TITLE, SECURITY_STANDARD_TITLE } from "./domain/sessions";

/** The titles a policy goes by, in the order the briefing lists them. Matched case-insensitively. */
export const POLICY_TITLES: readonly string[][] = [
  [SECURITY_STANDARD_TITLE],
  ["Verification standard"],
  [QUALITY_REGISTER_TITLE],
  ["UX standard"],
  // afk's design system is its DESIGN.md; elsewhere it is "Design system".
  ["Design system", "DESIGN.md"],
];

/** Every title, lower-cased, as the store matches them. */
export const POLICY_TITLE_KEYS: string[] = POLICY_TITLES.flat().map((t) => t.toLowerCase());

/** One policy as the store finds it: its id, title, owner and content, from which its shape or its headings are taken. */
export interface PolicyDoc {
  id: string;
  title: string;
  roleJob: string | null;
  content: string;
  /**
   * Its role's reference, where the role keeps one beside it (AFK-7225): the
   * tech lead's Quality reference beside the Quality register, named with it
   * wherever a briefing lists the policies, since a Verify reads both.
   */
  reference?: { id: string; title: string };
}

/** The reference each policy names beside it, by the policy's title and the role that keeps both (AFK-7225). */
export const POLICY_REFERENCES: readonly { policy: string; role: string; title: string }[] = [
  { policy: QUALITY_REGISTER_TITLE, role: "tech_lead", title: QUALITY_REFERENCE_TITLE },
];
