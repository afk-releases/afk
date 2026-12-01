import { listConnections } from "./store/bound/connections";
import { signedDocFor } from "./store/bound/docs";
import { getProduct, setProductRole } from "./store/bound/products";
import { openFirstDraft } from "./open-first-draft";
import { adapterFor } from "./connections/check";
import { readConnectionCredential } from "./connections/credential";
import { TOOLS, type TrackerShape } from "./connections/types";
import { sessionFactory } from "./session-factories";
import { workingAgreementDraftTask } from "./wakes";
import { log } from "./log";
import { refusedForGood } from "./domain/sessions";
import { mirrorProduct } from "./mirror";

/**
 * The Working agreement's first draft (AFK-2654): adding an unmanaged
 * product switches its ops manager on and wakes it, unattended, to draft the
 * agreement from what the team publishes and what its tracker says of
 * itself. It runs from the person's Add, never a clock, so it starts on the
 * integration tier too. It mirrors the product's repos first, so the drafter's
 * briefing names them and its clone has a fetch to read (AFK-12393).
 */

/** What the product's tracker says of itself (`TrackerPort.describe`), or null where it has none, can't say, or failed. */
async function trackerSays(productId: string, clientId: string): Promise<{ name: string; said: TrackerShape } | null> {
  const conn = (await listConnections(productId)).find((c) => c.kind === "tracker");
  const describe = conn ? adapterFor(conn.tool)?.tracker?.describe : undefined;
  if (!conn || !describe) return null;
  try {
    const credential = await readConnectionCredential(conn.credentialRef);
    return { name: TOOLS[conn.tool].name, said: await describe({ tool: conn.tool, place: conn.place, reach: conn.reach, credential, clientId }) };
  } catch (e) {
    log.warn("working-agreement", `${productId}: ${conn.tool} couldn't say what it is: ${(e as Error).message}`);
    return null;
  }
}

/**
 * Switch an unmanaged product's ops manager on and tell it to draft the
 * Working agreement, unless one is accepted or a first draft already waits.
 * How it went, or null where nothing was owed.
 */
export async function kickOffWorkingAgreement(productId: string): Promise<"told" | "woke" | "saved" | "dropped" | null> {
  const product = await getProduct(productId);
  if (product?.managed !== false) return null;
  if (!product.rolesOn.includes("ops_manager")) await setProductRole(productId, "ops_manager", true);
  if ((await signedDocFor(productId, "ops_manager"))?.acceptedAt) return null;
  if (await openFirstDraft(productId, "ops_manager")) return null;
  // The mirror sweep would give the repos their rows minutes after the drafter woke; a failed fetch still drafts.
  await mirrorProduct(product).catch((e) => log.warn("working-agreement", `${productId}: its repos weren't mirrored before the draft: ${(e as Error).message}`));
  const task = workingAgreementDraftTask(product.name, await trackerSays(productId, product.clientId));
  const key = "working_agreement_draft";
  const r = await sessionFactory("tellRole")({ productId, job: "ops_manager" }, key, { message: task, event: { type: key, payload: {} } }, { wakeLabel: "Drafting the Working agreement" });
  if ("told" in r || "held" in r) return "told";
  if ("woke" in r) return "woke";
  if ("refused" in r) return refusedForGood(r.refused) ? "dropped" : "saved";
  return "dropped";
}
