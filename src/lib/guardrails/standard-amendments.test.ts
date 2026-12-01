// Amendments to the Security standard while the user is away (AFK-1004): the
// Ops policy's Inbox flow, extended to the Security lead's own document.

import { describe, expect, it } from "vitest";
import { claimUntoldAmendments } from "../store/bound/amendments";
import { createDoc, getDoc, setDocAccepted } from "../store/bound/docs";
import { createProduct, getTodo, setTodoHold } from "../store/bound/products";
import { createTodo } from "../store/bound/todo-writes";
import { applyAmendment, draftOnTrust, settlePendingAmendment } from "../amendments";

const STANDARD = "## Known exceptions\n\n- None yet.\n";
const POLICY = "## Allowed\n\nOn stg: kubectl logs.\n";

async function board() {
  const product = await createProduct(`standard-${Math.random().toString(36).slice(2)}`);
  const standard = await createDoc({ productId: product.id, roleJob: "security_lead" }, "Security standard", STANDARD);
  await setDocAccepted(standard.id, true);
  const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", POLICY);
  await setDocAccepted(policy.id, true);
  const trust = async () => {
    const t = await createTodo(product.id, "Fixture keys are an exception", { creator: "agent" });
    await setTodoHold(t.id, "trust", null, null, null, null, null);
    return (await getTodo(t.id))!;
  };
  return { product, standard, policy, trust };
}

describe("a Security standard amendment", () => {
  it("is checked against the standard, not the Ops policy, and Accept writes the standard", async () => {
    const { product, standard, policy, trust } = await board();
    const edit = { oldString: "- None yet.", newString: "- A tier's fixture key that signs nothing real.", replaceAll: false };
    expect(await applyAmendment(product.id, edit)).toMatchObject({ error: expect.stringMatching(/Ops policy/) });
    expect(await applyAmendment(product.id, edit, "security_lead")).toMatchObject({ docId: standard.id });

    const t = await trust();
    const drafted = await draftOnTrust(product.id, t, null, edit, "security_lead");
    expect(drafted.document).toBe("security_lead");
    await expect(draftOnTrust(product.id, t, null, { oldString: "kubectl logs.", newString: "kubectl logs and get.", replaceAll: false })).rejects.toThrow(
      /Security standard, not the Ops policy/,
    );

    const accepted = await settlePendingAmendment(drafted.id, "accepted", null);
    expect(accepted?.outcome).toBe("accepted");
    expect((await getDoc(standard.id))!.content).toContain("signs nothing real");
    expect((await getDoc(policy.id))!.content).toBe(POLICY);

    // Its answer is the Security lead's to hear, never the ops manager's.
    expect(await claimUntoldAmendments(product.id)).toEqual([]);
    expect((await claimUntoldAmendments(product.id, "security_lead")).map((a) => a.id)).toEqual([drafted.id]);
  });
});
