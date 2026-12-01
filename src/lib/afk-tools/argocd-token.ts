import { createHash } from "node:crypto";
import { z } from "zod";
import { listDeliveries, listDeliveryTargets } from "../store/bound/deliveries";
import { argocdRun, argocdStandInAllowed } from "../delivery/argocd";
import { deliverySecretRef, readDeliverySecret, writeDeliverySecret } from "../delivery/secrets";
import { arg, type AfkResult, type AfkRun, type AfkTool } from "./types";

/**
 * An ArgoCD project role's token, minted and stored as a delivery secret
 * of the product's client (AFK-1081), so that a target ArgoCD syncs can name
 * it from its first delivery. Unlike mint-asc-token, the token goes to no
 * one: afk's server runs `argocd proj role create-token` as the step's
 * credential (an ArgoCD API token with `projects, update` on the project),
 * writes what it prints into the secret, and the record and the caller get
 * its reference, id, expiry and a sha256 prefix.
 *
 * - Every token expires: the declaration names a term of 1 to 365 days,
 *   and the expiry comes back for the ops manager's expiry register.
 * - The secret is written over only with `replace`, and never while a
 *   delivery reading it runs. The token it held is then revoked, once the
 *   new one is stored, by its issued-at; if that fails, the record says the
 *   command that revokes it.
 * - A token whose store fails is revoked at once.
 */

interface ArgocdConfig {
  server: string;
  project: string;
  role: string;
  days: number;
  secret: string;
}

const fingerprint = (token: string) => `sha256:${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;

/** A token's claims, read without verifying: ArgoCD's own JWT names its id, issued-at and expiry. */
function claimsOf(token: string): { jti?: string; iat?: number; exp?: number; sub?: string } | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[\w-]+$/.test(parts.join(""))) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString()) as { jti?: string; iat?: number; exp?: number; sub?: string };
  } catch {
    return null;
  }
}

/** What a failed argocd call said, with any token-shaped run masked: the record never carries one. */
const said = (out: string) => out.replace(/[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g, "[token]").slice(-500);

export const mintArgocdToken: AfkTool<ArgocdConfig> = {
  name: "mint-argocd-token",
  summary:
    "Mints an ArgoCD project role's token (1 to 365 days) and stores it as a delivery secret of the product's client, for a target ArgoCD syncs to name. The token goes to no session: the record and the caller get its reference, id, expiry and a sha256 prefix. replace writes over the secret and revokes the token it held.",
  config: z.object({
    server: z
      .string()
      .regex(/^(?:[a-z0-9.-]+(?::\d{1,5})?(?:\/[\w./-]*)?|stub:\/\/argocd)$/i, "ArgoCD's host, as ARGOCD_SERVER takes it: argocd.example.com[:port]")
      .describe("ArgoCD's server; stub://argocd only on the integration tier and in the suite"),
    project: z.string().regex(/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/, "an AppProject's name").describe("The AppProject whose role it mints for"),
    role: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/, "a project role's name").describe("The project role the token is of, e.g. deliver"),
    days: z.number().int().min(1).max(365).describe("Its term: every token minted this way expires"),
    secret: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/, "a delivery secret's name").describe("The delivery secret of the client it is stored as, which the target names"),
  }),
  needs: "anywhere",
  credential: "required",
  args: () => ({
    replace: arg("boolean", "Write over the token the secret holds, and revoke that token once the new one is stored"),
  }),
  check: (c) => (c.server.startsWith("stub://") && !argocdStandInAllowed() ? `${c.server} is the integration tier's stand-in for ArgoCD, and this afk is not the tier` : null),
  describe: (c) => [
    `a token of role ${c.role} in project ${c.project} on ${c.server}, ${c.days} days, stored as the delivery secret ${c.secret}: never handed to the caller`,
  ],
  async run(r: AfkRun<ArgocdConfig>): Promise<AfkResult> {
    const { server, project, role, days, secret } = r.config;
    const ref = deliverySecretRef(r.product.clientId, secret);
    const held = await readDeliverySecret(ref).catch(() => null);
    if (held && r.args.replace !== true) {
      return { code: 1, out: `${ref} holds a token already${held.id ? ` (${held.id}, expiring ${held.expires_at})` : ""}: call with replace=true to replace it and revoke the one it holds` };
    }
    if (held) {
      const readers = (await listDeliveryTargets(r.product.id)).filter((t) => t.spec.kind === "kubernetes" && t.spec.sync.credential === ref).map((t) => t.name);
      for (const target of readers) {
        const running = (await listDeliveries(r.product.id, { target, limit: 5 })).find((d) => d.state === "running");
        if (running) return { code: 1, out: `a delivery to ${target}, which reads ${ref}, is running (${running.id}): replace it once that delivery ends` };
      }
    }
    const mintWith = (await readDeliverySecret(r.place.credential!)) as Record<string, string>;
    const auth = mintWith.token ?? mintWith.value ?? (Object.keys(mintWith).length === 1 ? Object.values(mintWith)[0] : "");
    if (!auth) return { code: 1, out: `${r.place.credential} holds no ArgoCD token (field token)` };
    // ArgoCD revokes by issued-at, to the second: a replacement issued in the old token's second would be revoked with it.
    const oldIat = held ? Number(held.iat) : NaN;
    while (Number.isInteger(oldIat) && Math.floor(Date.now() / 1000) <= oldIat && Date.now() / 1000 - oldIat < 2) await new Promise((res) => setTimeout(res, 100));
    const id = `afk-${secret}-${Date.now().toString(36)}`;
    const minted = await argocdRun(server, auth, ["proj", "role", "create-token", project, role, "-e", `${days}d`, "-i", id, "-t"], 2 * 60_000);
    const token = minted.stdout.trim();
    const claims = minted.ok ? claimsOf(token) : null;
    if (!minted.ok || !claims || typeof claims.iat !== "number") {
      return { code: 1, out: `ArgoCD didn't mint a token of proj:${project}:${role} on ${server}: ${said(minted.ok ? "it printed no token" : minted.out)}` };
    }
    const revoke = (iat: number) => argocdRun(server, auth, ["proj", "role", "delete-token", project, role, String(iat)], 2 * 60_000);
    const revokeBy = (iat: number) => `ARGOCD_SERVER=${server} argocd proj role delete-token ${project} ${role} ${iat}, as a token with projects, update on ${project}`;
    const expires = typeof claims.exp === "number" ? new Date(claims.exp * 1000).toISOString() : "never";
    try {
      await writeDeliverySecret(r.product.clientId, secret, { token, id: claims.jti ?? id, iat: String(claims.iat), expires_at: expires, server, project, role });
    } catch (e) {
      const undone = await revoke(claims.iat);
      return {
        code: 1,
        out: `storing the token as ${ref} failed (${e instanceof Error ? e.message : String(e)}), so ${undone.ok ? `afk revoked it (issued-at ${claims.iat})` : `revoking it failed too (${said(undone.out)}): revoke it with ${revokeBy(claims.iat)}`}`,
      };
    }
    const lines = [
      `stored a token of proj:${project}:${role} on ${server} as ${ref}: id ${claims.jti ?? id}, issued-at ${claims.iat}, expiring ${expires}, ${fingerprint(token)} (the token went to the secret, not to this record or the caller)`,
    ];
    if (held) {
      const old = Number(held.iat);
      const sameRole = held.server === server && held.project === project && held.role === role;
      if (!sameRole || !Number.isInteger(old)) {
        lines.push(`the token it replaced (${held.id ?? "not minted by afk"}) names no issued-at of proj:${project}:${role} on ${server}, so afk can't revoke it: revoke it where it was issued`);
      } else {
        const gone = await revoke(old);
        lines.push(
          gone.ok
            ? `revoked the token it replaced: ${held.id}, issued-at ${old}, with argocd proj role delete-token ${project} ${role} ${old}`
            : `revoking the token it replaced (${held.id}) failed: ${said(gone.out)}. Revoke it with ${revokeBy(old)}`,
        );
        if (!gone.ok) return { code: 1, out: lines.join("\n") };
      }
    }
    return { code: 0, out: lines.join("\n") };
  },
};
