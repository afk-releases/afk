import { deliverySecretRef, deliveryToken, removeDeliverySecret } from "../delivery/secrets";
import type { VercelTargetSpec } from "../domain/releases";
import { log } from "../log";
import { getConnection, listAllConnections } from "../store/bound/connections";
import { evaluatedDeliveries, listAllDeliveryTargets, putDeliveryTarget, runningDeliveries } from "../store/bound/deliveries";
import { listProductsForClient } from "../store/bound/products";
import { getSetting, setSetting } from "../store/bound/settings";
import { forgetVercelSecret, linkVercelConnection, listVercelInstallations } from "../store/bound/vercel";
import { connectVercelInstallation } from "./connect";
import { readConnectionCredential } from "./credential";
import { vercelTokenOf } from "./vercel";
import { readVercelIntegrationReady } from "./vercel-integration";

/** The setting that names, by team id, the build whose boot moved each installation's token into a connection (AFK-10069). */
export const MOVED_BY = "vercel_secrets_moved_by";

/** The build this process runs, as the move marks it; empty for a dev server. */
const thisBuild = () => process.env.NEXT_PUBLIC_AFK_VERSION ?? "";

function parseMovedBy(raw: string | null | undefined): Record<string, string> {
  try {
    const parsed = JSON.parse(raw ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/**
 * The move of each client's Vercel binding into a connection (AFK-9817,
 * the plan's Verify F8), run at every boot and doing nothing once done.
 * Each installation of afk's integration whose token is still only its
 * client's delivery secret `vercel-<team>` gets a connection to its team,
 * as afk's integration, with the token copied into the connection's key,
 * and a `deliver` use for each of the client's Vercel targets on that team.
 * Where the client already has a connection to the team, the installation
 * names that one. The delivery secret stays where it is until a boot of
 * another build retires it (`retireVercelSecrets`), so the move marks the
 * build that made it. How many installations it moved.
 */
export async function moveVercelBindings(build = thisBuild()): Promise<number> {
  const waiting = (await listVercelInstallations()).filter((i) => !i.connectionId && i.secretName);
  if (!waiting.length) return 0;
  const integration = await readVercelIntegrationReady().catch(() => null);
  let moved = 0;
  for (const i of waiting) {
    try {
      const held = (await listAllConnections()).find((c) => c.tool === "vercel" && c.clientId === i.clientId && c.reach === i.teamSlug);
      const id = held
        ? held.id
        : (
            await connectVercelInstallation(i.clientId, {
              token: await deliveryToken(deliverySecretRef(i.clientId, i.secretName)),
              teamId: i.teamId,
              teamSlug: i.teamSlug,
              integration: integration?.slug ?? "afk's Vercel integration",
              replacing: null,
            })
          ).id;
      await setSetting(MOVED_BY, JSON.stringify({ ...parseMovedBy(await getSetting(MOVED_BY)), [i.teamId]: build }));
      await linkVercelConnection(i.teamId, id);
      moved++;
    } catch (e) {
      log.error("vercel", `Vercel team ${i.teamSlug}'s ${i.secretName} was not moved into a connection: ${(e as Error).message}`);
    }
  }
  return moved;
}

/**
 * The second copy of each moved token taken away (AFK-10069), at every boot
 * after the move. An installation whose token a connection holds, moved by a
 * build other than this one (one moved before the move marked its build
 * counts as another's), has its delivery secret `vercel-<team>` removed from
 * the client's delivery mount, and stops naming it. First, each of the
 * client's Vercel targets on the team whose `credential` is that secret is
 * declared again without it, so it delivers through the connection alone. An
 * installation is left for a later boot while any of those targets has a
 * delivery evaluated or running, since a target is not declared again under
 * a delivery of it (the Ops policy's Delivery), and where its connection
 * holds no token. A target whose team no connection reaches is never
 * touched. How many secrets it removed.
 */
export async function retireVercelSecrets(build = thisBuild()): Promise<number> {
  const waiting = (await listVercelInstallations()).filter((i) => i.connectionId && i.secretName);
  if (!waiting.length) return 0;
  const movedBy = parseMovedBy(await getSetting(MOVED_BY));
  const inFlight = new Set([...(await evaluatedDeliveries()), ...(await runningDeliveries())].map((d) => `${d.productId}/${d.target}`));
  let retired = 0;
  for (const i of waiting) {
    if (movedBy[i.teamId] === build) continue;
    try {
      const conn = await getConnection(i.connectionId!);
      if (!conn || !vercelTokenOf(await readConnectionCredential(conn.credentialRef))) continue;
      const ref = deliverySecretRef(i.clientId, i.secretName);
      const own = new Set((await listProductsForClient(i.clientId)).map((p) => p.id));
      const naming = (await listAllDeliveryTargets()).filter(
        (t) => own.has(t.productId) && t.spec.kind === "vercel" && (t.spec as VercelTargetSpec).team === conn.reach && (t.spec as VercelTargetSpec).credential === ref,
      );
      const held = naming.filter((t) => inFlight.has(`${t.productId}/${t.name}`));
      if (held.length) {
        log.info("vercel", `Vercel team ${i.teamSlug}'s ${i.secretName} stays until a later boot, since a delivery to ${held.map((t) => t.name).join(", ")} is under way`);
        continue;
      }
      for (const t of naming) {
        const { credential: _gone, ...spec } = t.spec as VercelTargetSpec;
        await putDeliveryTarget(t.productId, t.name, spec as VercelTargetSpec);
      }
      await removeDeliverySecret(i.clientId, i.secretName);
      await forgetVercelSecret(i.teamId);
      retired++;
    } catch (e) {
      log.error("vercel", `Vercel team ${i.teamSlug}'s ${i.secretName} was not removed: ${(e as Error).message}`);
    }
  }
  return retired;
}
