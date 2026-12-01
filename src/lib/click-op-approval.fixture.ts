import { approvedPlatform, planWorldFor, platformOf } from "./click-op-declared";
import type { ClickOp } from "./domain/click-ops";

/**
 * What an Approve keeps of a click op's platform, for a test that writes an
 * approval straight into the store (AFK-12280): the digest the pane drew,
 * so a driver starts on it as it would on a person's Approve.
 */
export async function approvalPlatform(todo: { productId: string; clickOp: ClickOp | null }): Promise<{ platform?: string }> {
  return approvedPlatform(todo.clickOp!, platformOf(todo.clickOp!, await planWorldFor(todo.productId)));
}
