import { headsByRepo } from "../product-workspace";
import { recordArchPass, recordOperationsPass, recordSecurityPass, recordUxPass } from "../store/bound/products";
import { JOB_PROFILE, PLATFORM_SKILLS } from "../job-profiles";
import type { Seat } from "../session-channels";
import { requireProduct } from "./product";
import { defTool, type HarnessTool } from "../harness-tool";

/** The skill whose pass each meter's stamp ends. */
const STAMP_SKILL: Record<string, string> = {
  record_architecture_pass: PLATFORM_SKILLS.improveArchitecture,
  record_security_pass: PLATFORM_SKILLS.securityPass,
  record_operations_pass: PLATFORM_SKILLS.operationsPass,
  record_ux_pass: PLATFORM_SKILLS.improveUx,
};

/**
 * The four pass meters, each stamped when its pass completes, and each
 * served only to a seat whose job may run that pass (AFK-2567): a Do, a
 * Verify or a seat with no job runs none, so it holds none.
 */
export function passTools(seat: Seat): HarnessTool[] {
  const skills = seat.job ? JOB_PROFILE[seat.job].skills : [];
  return stampTools(seat).filter((t) => skills.includes(STAMP_SKILL[t.name]));
}

function stampTools({ productId }: Seat): HarnessTool[] {
  return [
    defTool(
      "record_architecture_pass",
      "Stamp the codebase-pass meter: call this when a codebase pass (/improve-codebase-architecture) completes. It stamps every repo at its current HEAD in one act, because a pass looks at the whole codebase — the platform shows commits-since-last-pass summed across the repos as the staleness meter, and this resets it.",
      {},
      async () => {
        const heads = await headsByRepo(await requireProduct(productId));
        const p = await recordArchPass(productId, heads);
        return JSON.stringify({ product: p!.name, stamped: heads });
      },
    ),
    defTool(
      "record_security_pass",
      "Stamp the security-pass meter: call this when an afk:security-pass pass completes. It stamps this product's security-pass timestamp, which the security-pass schedule reads — a security pass sweeps the product as a whole, as a UX pass judges it.",
      {},
      async () => {
        const p = await recordSecurityPass(productId);
        return JSON.stringify({ product: p!.name, lastSecurityPassAt: p!.lastSecurityPassAt });
      },
    ),
    defTool(
      "record_operations_pass",
      "Stamp the operations pass: call this when an afk:operations-pass pass completes. It stamps the time and the places this product serves people from as the accepted Ops policy's `serves:` lines name them now, which the operations-pass schedule reads: a place the policy names that this stamp doesn't hold makes the pass due again at once. It takes no places of yours, and hands back the ones it stamped, so a pass that judged fewer, as when the policy changed during it, can see that and judge the rest.",
      {},
      async () => {
        const { servingPlacesOf } = await import("../ops-wakes");
        const places = await servingPlacesOf(productId);
        const p = await recordOperationsPass(productId, places);
        return JSON.stringify({ product: p!.name, lastOperationsPassAt: p!.lastOperationsPassAt, places: p!.lastOperationsPassPlaces });
      },
    ),
    defTool(
      "record_ux_pass",
      "Stamp the UX-pass meter: call this when an /improve-ux pass completes. It stamps this product's UX-pass timestamp — a UX pass judges the product's surfaces as a whole, not one repo's commit history, so unlike record_architecture_pass this is a single timestamp, not a HEAD per repo.",
      {},
      async () => {
        const p = await recordUxPass(productId);
        return JSON.stringify({ product: p!.name, lastUxPassAt: p!.lastUxPassAt });
      },
    ),
  ];
}
