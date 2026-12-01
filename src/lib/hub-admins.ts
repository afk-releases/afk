/**
 * A hub's bootstrap Admins (AFK-1036): who its chart names Admin at All
 * clients. Who holds which role is `roles.ts` (AFK-1037), which reads them. A
 * module of its own (AFK-2258) so `.afk/guardrails.yaml` holds it without
 * holding the rest of `people.ts`.
 */
import { log } from "./log";

/** One of a hub's bootstrap Admins, as its chart names them. */
export interface BootstrapAdmin {
  issuer: string;
  subject: string;
  label: string;
}

/**
 * A hub's bootstrap Admins (AFK-1036): the chart's `admins`, each an issuer
 * and a subject, Admin at All clients. A hub needs its first Admin before
 * anyone can map a provider's groups to roles, so they stay after roles
 * arrive. The issuer defaults to the hub's own provider's.
 */
export function bootstrapAdmins(env: Record<string, string | undefined> = process.env): BootstrapAdmin[] {
  const raw = env.AFK_HUB_ADMINS?.trim();
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log.warn("hub-admins", "AFK_HUB_ADMINS does not parse: this hub has no Admin");
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const issuer = env.AFK_OIDC_ISSUER?.trim() ?? "";
  return parsed.flatMap((a) => {
    const o = a as Partial<BootstrapAdmin>;
    if (typeof o?.subject !== "string" || !o.subject.trim()) return [];
    const subject = o.subject.trim();
    return [{ issuer: (typeof o.issuer === "string" && o.issuer.trim()) || issuer, subject, label: o.label?.trim() || subject }];
  });
}
