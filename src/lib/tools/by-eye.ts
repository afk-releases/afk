import { z } from "zod";
import { getAssetMeta } from "../store/bound/assets";
import { byEyeChecksOf, getByEyeCheck, markByEyeSetUp, putByEyeCheck, settleByEyeCheck, waitingByEyeCheck } from "../store/bound/by-eye";
import { getTodo } from "../store/bound/products";
import { assetOwnerOf } from "../store/bound/reach";
import { byEyeEnvironment, byEyeReachedAt, nowhereToLook } from "../by-eye";
import { ASSET_URL_PREFIX } from "../assets";
import { BY_EYE_SET_UPS, type ByEyeCheck } from "../domain/activity";
import { requireProduct } from "./product";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * The UX manager's hands on by-eye checks (AFK-1953): the Inbox items it
 * puts from its list of what is not yet verified by eye. A person settles
 * one (Accept, Redirect) and asks for its set-up (*Set it up*) from the
 * Inbox; the UX manager puts, reads, stamps its set-up and withdraws.
 */

const short = (c: ByEyeCheck) => ({
  id: c.id,
  item: c.item,
  title: c.title,
  question: c.question,
  bring: c.bring,
  steps: c.steps,
  picture: c.picture,
  surface: c.surfaceRef,
  line: c.line,
  environment: c.environment,
  setUp: c.setUp,
  setUpAskedAt: c.setUpAskedAt,
  setUpAt: c.setUpAt,
  setUpNote: c.setUpNote,
  outcome: c.outcome,
  note: c.note,
  settledAt: c.settledAt,
  createdAt: c.createdAt,
});

/** `asset:<id>`, stored on one of this product's todos. */
async function pictureOf(productId: string, picture: string): Promise<string> {
  const id = picture.trim().replace(/^!\[[^\]]*\]\((.*)\)$/, "$1").replace(ASSET_URL_PREFIX, "");
  const meta = await getAssetMeta(id);
  if (!meta || !meta.mediaType.startsWith("image/")) throw new Error(`${picture} is not a stored picture: add_asset it first and pass the asset: reference add_asset returns`);
  const owner = await assetOwnerOf(id);
  const todo = owner?.todoId ? await getTodo(owner.todoId) : null;
  if (todo?.productId !== productId) throw new Error(`${picture} isn't stored on one of this product's todos: add_asset it on the todo for the surface`);
  return `${ASSET_URL_PREFIX}${id}`;
}

async function requireCheck(productId: string, id: string): Promise<ByEyeCheck> {
  const check = await getByEyeCheck(id);
  if (!check || check.productId !== productId) throw new Error(`no by-eye check ${id} on this product`);
  return check;
}

export function byEyeTools(productId: string, sessionId: string): HarnessTool[] {
  return [
    defTool(
      "read_by_eye",
      "Read this product's by-eye checks, newest first: each one open in the Inbox and each settled, with the id, your list's item, title, question, what to bring, steps, picture, the todo for the surface, the environment the check looks at, when the user asked for the set-up and when you set it up, and how it was settled (accepted, redirected with the user's words, or withdrawn with yours). environment is where checks look now: the product's by_eye delivery target, its newest landing (`integration`) where it declares no environment, and null where it declares one and names no by_eye, since no product keeps an integration, and then no check can be put. reachedAt is when it last received something, where afk knows.",
      {},
      async () => {
        const product = await requireProduct(productId);
        const reached = (await byEyeReachedAt([product])).get(product.id);
        const checks = await byEyeChecksOf(productId);
        return JSON.stringify({
          environment: reached?.environment ?? (await byEyeEnvironment(product)),
          reachedAt: reached?.at ?? null,
          waiting: checks.filter((c) => !c.outcome).map(short),
          settled: checks.filter((c) => c.outcome).map(short),
        });
      },
    ),
    defTool(
      "put_by_eye",
      "Put one item from your list of what is not yet verified by eye to the Inbox as a by-eye check, once the change has reached the environment checks look at (read_by_eye's environment). It is refused where that is null: the product's .afk/environment.yaml must name the delivery target its devices reach in by_eye first. item is your list's own name for it, which keys the check: write it the same each time (case, spacing and a closing full stop are ignored), so a second check while one is open for it is refused and an earlier one's answer shows under Before. title is the row's subject in a few words; question is what the user answers by eye, in one sentence; bring is what they need to hand (\"Your iPhone\", \"The back office, beside it\"); steps are what they do once it is set up, in order; picture is a picture of what they should see, an asset: reference from add_asset on the todo for the surface; surface is that todo's ref; line is where the change came from, as one line (\"AFK-12 landed the confirm on 13 Oct\"). A step may link an http or https address as Markdown, [words](https://…), which the Inbox shows as a link; any other address shows as its words. set_up says who makes the state: steps where the first step makes it itself (it starts a scripted todo, say), so the item offers no Set it up; or ux_manager, the default, where the user presses Set it up when they have the device in hand and you set it up then. Set nothing up here.",
      {
        item: z.string().trim().min(1).max(300).describe("Your list's own name for the item: it keys the check"),
        title: z.string().trim().min(1).max(120),
        question: z.string().trim().min(1).max(600),
        bring: z.array(z.string().trim().min(1).max(80)).max(6).default([]),
        steps: z.array(z.string().trim().min(1).max(400)).min(1).max(12),
        picture: z.string().trim().min(1).optional().describe("asset:<id>, from add_asset on the todo for the surface"),
        surface: z.string().trim().min(1).optional().describe("The ref of the todo for the surface"),
        line: z.string().trim().min(1).max(200).optional(),
        set_up: z.enum(BY_EYE_SET_UPS).optional().describe("steps where the first step makes the state; ux_manager where you set it up on the user's Set it up"),
      },
      async ({ item, title, question, bring, steps, picture, surface, line, set_up }) => {
        const product = await requireProduct(productId);
        const environment = await byEyeEnvironment(product);
        if (environment === null) throw new Error(nowhereToLook(product));
        const already = await waitingByEyeCheck(productId, item);
        if (already) throw new Error(`a check for ${JSON.stringify(item)} is already open in the Inbox (id ${already.id}), put ${already.createdAt}: nothing is put twice`);
        let surfaceRef: string | null = null;
        if (surface) {
          const todo = await getTodo(surface);
          if (!todo || todo.productId !== productId) throw new Error(`no todo ${surface} on this product`);
          surfaceRef = todo.ref;
        }
        const check = await putByEyeCheck({
          productId,
          item,
          title,
          question,
          bring,
          steps,
          picture: picture ? await pictureOf(productId, picture) : null,
          surfaceRef,
          line: line ?? null,
          environment,
          setUp: set_up,
          sessionId,
        });
        if (!check) throw new Error(`a check for ${JSON.stringify(item)} was put as you called: nothing is put twice`);
        return JSON.stringify({ put: short(check) });
      },
    ),
    defTool(
      "by_eye_set_up",
      "Mark a by-eye check as set up, once you have set it up with this product's own set-up after the user pressed Set it up: check is the check id, and note one line the item shows them (\"The till on your iPhone, working from Drawer 2, with a bill open\"). While you set it up the item counts as waiting on nobody; your stamp brings it back to the top of the user's Inbox, unread, reading Ready to check with your note, and sends one notification. Where your turn on the press ends without a stamp, or 30 minutes pass, it comes back saying it wasn't set up. It shows too when the environment has received something since.",
      {
        check: z.string().min(1),
        note: z.string().trim().min(1).max(200),
      },
      async ({ check, note }) => {
        const c = await requireCheck(productId, check);
        if (c.outcome) throw new Error(`this check was already ${c.outcome}`);
        const marked = await markByEyeSetUp(c.id, note);
        if (!marked) throw new Error("this check was settled as you called");
        return JSON.stringify({ setUp: short(marked) });
      },
    ),
    defTool(
      "withdraw_by_eye",
      "Take an open by-eye check out of the Inbox once the question no longer applies: the item is off your list, or the thing checked has changed past it. reason says why in a line, which History records. A check the user settles is never withdrawn.",
      {
        check: z.string().min(1),
        reason: z.string().trim().min(1).max(300),
      },
      async ({ check, reason }) => {
        const c = await requireCheck(productId, check);
        const settled = await settleByEyeCheck(c.id, "withdrawn", reason, null);
        if (!settled) throw new Error(`this check was already ${c.outcome ?? "settled"}`);
        return JSON.stringify({ withdrawn: short(settled) });
      },
    ),
  ];
}
