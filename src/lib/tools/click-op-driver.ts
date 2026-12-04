import { z } from "zod";
import { awaitSignIn, fillFromCredential, finishClickOp, keepFromPage } from "../click-op-driver";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * A click op driver's four tools (AFK-10220, AFK-10225): the wait for the
 * approver's sign-in, a key kept from a page and a credential typed into
 * one, each moved by afk's server so the driver never sees it, and its
 * closing line. afk's server records each press itself, and starts, signs
 * out and ends the driver itself, so nothing else here is the driver's to
 * call.
 */
export function clickOpDriverTools(sessionId: string): HarnessTool[] {
  return [
    defTool(
      "await_sign_in",
      "Wait for the approver to sign in on your browser: call it to sign in, and afk opens the platform's sign-in page in your browser. Where it answers that your browser isn't open yet, open the page it names and call it again. Call it again whenever the platform asks the person to confirm it's them (a sudo prompt, an MFA check). It holds your turn until they hand the screen back, or 15 minutes pass. Then afk reads which account the platform shows: where it is the approved account you go on with the steps from the page afk left open; anything else, or nobody signing in, ends this run, and you stop.",
      {},
      async () => await awaitSignIn(sessionId),
    ),
    defTool(
      "keep_from_page",
      "Keep a key the page shows, without seeing it: name the element showing it by its ref from the page's snapshot (or as role=…[name=\"…\"]), and one of the slots the click op keeps. afk reads the value from the page, puts it on the Credentials card under that slot's name, and hides it on the page from then on. You hear only that it was kept, and its length.",
      {
        target: z.string().min(1).max(300).describe('The element\'s ref from the page\'s snapshot, e12, or role=generic[name="Private key"]'),
        slot: z.string().min(1).max(200).describe("The name of one of the slots the click op keeps"),
      },
      async ({ target, slot }) => await keepFromPage(sessionId, target, slot),
    ),
    defTool(
      "fill_from_credential",
      "Type a credential into a field, without seeing it: name the field by its ref from the page's snapshot (or as role=textbox[name=\"…\"]), and one of the credentials the click op uses. afk's judge reads it as a press first; then afk types the credential from the Credentials card into the field and hides the field from then on. You hear only that it was filled.",
      {
        target: z.string().min(1).max(300).describe('The field\'s ref from the page\'s snapshot, e12, or role=textbox[name="Deploy token"]'),
        credential: z.string().min(1).max(200).describe("The name of one of the credentials the click op uses"),
      },
      async ({ target, credential }) => await fillFromCredential(sessionId, target, credential),
    ),
    defTool(
      "finish_click_op",
      "End this click op with your closing line: what changed, and how the page shows it against what was approved. `done: false` where you couldn't do it, saying why. afk signs out of the platform, closes the click op done where its check passes, and ends this session once the turn is over.",
      {
        line: z.string().min(1).max(2000).describe("One or two sentences: what is now true, read from the page"),
        done: z.boolean().describe("true where the act is done as approved; false where you couldn't do it"),
      },
      async ({ line, done }) => await finishClickOp(sessionId, line, done),
    ),
  ];
}
