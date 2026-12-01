import type { ListedTodo } from "./domain/todos";
import type { ClickOp } from "./domain/click-ops";

/**
 * A click op's words and keys (AFK-10219, part 1 of the click ops plan):
 * an ask that carries a click op is labelled *Click op* wherever an ask's
 * label repeats (the UX manager's decision 18), and its Approve votes on a
 * gate of its own. Read on both sides, so it imports nothing of the server.
 */

/** The Inbox label of an ask carrying a click op, as the UX standard's Terms set it. */
export const CLICK_OP_LABEL = "Click op";

/** Whether a todo is an open ask's click op, or was one. */
export function isClickOp(todo: Pick<ListedTodo, "hold" | "clickOp">): todo is Pick<ListedTodo, "hold"> & { clickOp: ClickOp } {
  // A row from a release before, or one sent with its nulls left off, has no field at all.
  return todo.hold === "ask" && todo.clickOp != null;
}

/** An ask's label: *Click op* where it carries one, *Ask* otherwise. */
export function askLabel(todo: Pick<ListedTodo, "hold" | "clickOp">): "Click op" | "Ask" {
  return isClickOp(todo) ? CLICK_OP_LABEL : "Ask";
}

/** Why a click op can't type `name` (AFK-11002): no row of it on the Credentials card reaches the click op. */
export function noRowFor(name: string): string {
  return `The Credentials card holds no ${name} that reaches this click op: a row naming todos is typed only where it names the click op or the work waiting on it.`;
}

/** The chip a click op's pane heads with: "Click op · GitHub". */
export function clickOpChip(clickOp: Pick<ClickOp, "platform">): string {
  return `${CLICK_OP_LABEL} · ${clickOp.platform}`;
}

/**
 * The approval gate a click op's Approve votes on (ADR 0079): keyed on the
 * click op as it stands, as Install now keys its exact commit, so a rewrite
 * after Can't do this… starts a fresh gate.
 */
export function clickOpGateKey(todo: { id: string; clickOp: Pick<ClickOp, "hash"> }): string {
  return `click-op:${todo.id}:${todo.clickOp.hash}`;
}

/** The group an Approve needs, as the line in Approve's place names it: "a Production approver". */
export function clickOpApproverWords(clickOp: Pick<ClickOp, "approvers">): string {
  return clickOp.approvers === "guardrail" ? "a Guardrail approver" : "a Production approver";
}

/** What afk's browser goes to, as the pane names it: "GitHub's own sites". */
export function clickOpSites(clickOp: Pick<ClickOp, "platform">): string {
  return `${clickOp.platform}'s own sites`;
}

/** What starts each line a Terraform click op's run says where it got to with (AFK-10226), among its script's lines. */
export const TF_MARK = "afk-tf:";

/** A Terraform run's output as the pane shows it: Terraform's own lines, without the run's markers, which its steps already say. */
export function terraformOutput(output: string | null): string | null {
  if (output === null) return null;
  return output
    .split("\n")
    .filter((l) => !l.startsWith(`${TF_MARK} `))
    .join("\n");
}

/** What a plan's lines change, as Terraform counts them: a replace adds one and destroys one, and an import alone counts as imported. */
export function planCounts(lines: readonly { line: string }[]): { add: number; change: number; destroy: number; import: number } {
  const n = { add: 0, change: 0, destroy: 0, import: 0 };
  for (const { line } of lines) {
    const acts = line.split(/\s+/)[0].split(",");
    if (acts.includes("create")) n.add++;
    if (acts.includes("update")) n.change++;
    if (acts.includes("delete")) n.destroy++;
    if (acts[0] === "import" && acts.length === 1) n.import++;
  }
  return n;
}

/** A plan's counts in words, as the run's step names them: "1 to add, 1 to destroy"; "no changes" where there are none. */
export function planCountWords(lines: readonly { line: string }[]): string {
  const n = planCounts(lines);
  const words = [n.add && `${n.add} to add`, n.change && `${n.change} to change`, n.destroy && `${n.destroy} to destroy`, n.import && `${n.import} to import`].filter(Boolean);
  return words.length ? words.join(", ") : "no changes";
}

/**
 * The sign-in providers whose run hands a code back for its approver to
 * paste (AFK-11666): Google's, and the stand-in's that plays it on a copy.
 * click-op-device.ts's rows carry `codeBack` for exactly these, which its
 * test holds, so a page can say so without the rows' shell.
 */
export const CODE_BACK_PROVIDERS: readonly string[] = ["Google", "Stand-in code back"];

/** Whether a click op's run signs in by a code handed back, by its provider (AFK-11666). */
export function handsCodeBack(clickOp: Pick<ClickOp, "signIn">): boolean {
  if (clickOp.signIn.kind !== "device_code") return false;
  const name = (clickOp.signIn.provider ?? "").toLowerCase();
  return CODE_BACK_PROVIDERS.some((p) => p.toLowerCase() === name);
}
