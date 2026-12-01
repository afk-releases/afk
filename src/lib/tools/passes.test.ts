import { describe, expect, it } from "vitest";
import { createDoc, setDocAccepted, updateDoc } from "@/lib/store/bound/docs";
import { createProduct, getProduct } from "@/lib/store/bound/products";
import { OPS_POLICY_TITLE } from "../domain/sessions";
import { passTools } from "./passes";

/**
 * `record_operations_pass` (AFK-2878): it takes no places of the caller's,
 * and stamps those the accepted Ops policy serves at the call, which the
 * schedule compares with the policy's.
 */

const policy = (serves: string) =>
  ["# Ops policy", "", "```ops-schedule", "deliver: stg by do", "deliver: prd by ops_manager", serves, "```", ""].join("\n");

async function stamp(productId: string) {
  const tool = passTools({ productId, sessionId: "ops", job: "ops_manager", rolesOn: ["ops_manager"] }).find((t) => t.name === "record_operations_pass")!;
  return JSON.parse((await tool.run({} as never)) as string) as { lastOperationsPassAt: string; places: string[] };
}

describe("record_operations_pass", () => {
  it("stamps the places the accepted policy serves, and none while it serves nobody or isn't accepted", async () => {
    const product = await createProduct(`Operations ${Math.random().toString(36).slice(2)}`);
    const doc = await createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, policy("serves: prd\nserves: stg"));
    // Not accepted yet: nothing in the block is read.
    expect((await stamp(product.id)).places).toEqual([]);
    await setDocAccepted(doc.id, true);
    const stamped = await stamp(product.id);
    expect(stamped.places).toEqual(["prd", "stg"]);
    const after = (await getProduct(product.id))!;
    expect(after.lastOperationsPassAt).toBe(stamped.lastOperationsPassAt);
    expect(after.lastOperationsPassPlaces).toEqual(["prd", "stg"]);
    await updateDoc(doc.id, { content: policy("serves: none") });
    await setDocAccepted(doc.id, true);
    expect((await stamp(product.id)).places).toEqual([]);
  });
});
