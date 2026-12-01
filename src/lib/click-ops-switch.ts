import { getSetting, setSetting, deleteSetting } from "./store/bound/settings";
import { declaredPlatformsFor } from "./store/bound/click-op-platforms";
import { CLICK_OPS_ON_FACTS } from "./click-op-platforms";
import type { ClickOpsFacts } from "./walls";

/**
 * The Click ops switch (AFK-10220, decision 35 of the click ops plan, the
 * Security standard's *Click ops › Off*): one installation-wide setting an
 * Admin at All clients turns on and off on Settings. It ships off, and while
 * it is off no click op is approved and no driver starts, whatever a click
 * op says; a Stop still ends a driver already going.
 */
export const CLICK_OPS_SETTING = "click-ops";

/** Whether click ops are on here: only where an Admin turned them on. */
export async function clickOpsOn(): Promise<boolean> {
  return (await getSetting(CLICK_OPS_SETTING)) === "on";
}

/**
 * What the briefs read of the switch at spawn (AFK-10228): whether it is
 * on, and the platforms afk's list holds for a click op in its browser:
 * those whose signed-in account afk reads (`BROWSER_PLATFORMS`, AFK-11783).
 * The list is a real board's alone, never a copy's stand-in, since no
 * model reads a copy's sessions. Given the session's product, and while
 * declared platforms are on too (AFK-11818), it names the platforms that
 * product and its client declare; while they are off it reads exactly as
 * before them.
 */
export async function clickOpsFacts(productId?: string): Promise<ClickOpsFacts> {
  if (!(await clickOpsOn())) return { on: false, platforms: [] };
  if (!productId || !(await declaredPlatformsOn())) return CLICK_OPS_ON_FACTS;
  return { ...CLICK_OPS_ON_FACTS, declared: (await declaredPlatformsFor(productId)).map((d) => d.name) };
}

/**
 * The switch as a routed batch's `hand` questions read it (AFK-11239): read
 * when the batch is routed, and only where one hands an act over, so a batch
 * with none costs no read; with the declarations reaching the product it is
 * routed on (AFK-11818).
 */
export async function handClickOps(questions: readonly { hand?: unknown }[], productId?: string): Promise<{ clickOps?: ClickOpsFacts }> {
  return questions.some((q) => q.hand) ? { clickOps: await clickOpsFacts(productId) } : {};
}

/**
 * The declared-platforms switch (AFK-11816, decision 12 of AFK-11782's
 * plan, the Security standard's *Click ops*): one installation-wide setting
 * beside Click ops, shipped off. While it is off, a click op on a platform a
 * product or its client declared is refused at Approve, *Open the sign-in*
 * and *Try again*, and file_ask refuses one; afk's built-ins are untouched.
 */
export const DECLARED_PLATFORMS_SETTING = "click-ops-declared";

/** Whether declared platforms are on here: only where an Admin turned them on. */
export async function declaredPlatformsOn(): Promise<boolean> {
  return (await getSetting(DECLARED_PLATFORMS_SETTING)) === "on";
}

/** Turn declared platforms on or off. */
export async function setDeclaredPlatforms(on: boolean): Promise<void> {
  if (on) await setSetting(DECLARED_PLATFORMS_SETTING, "on");
  else await deleteSetting(DECLARED_PLATFORMS_SETTING);
}

/** What a press on a declared platform's click op is refused with while declared platforms are off. */
export const DECLARED_OFF = "Declared platforms are off on this AFK, so a click op acts only on afk's own: an Admin at All clients turns them on in Settings.";

/** What file_ask refuses a click op on a declared platform with while declared platforms are off. */
export const DECLARED_OFF_REFUSAL = "Declared platforms are off on this AFK, so no click op on a platform a product or its client declared can be approved: file the ask as steps the person follows, without click_op.";

/** Turn click ops on or off. */
export async function setClickOps(on: boolean): Promise<void> {
  if (on) await setSetting(CLICK_OPS_SETTING, "on");
  else await deleteSetting(CLICK_OPS_SETTING);
}

/** What a press that needs click ops on is refused with while they're off. */
export const CLICK_OPS_OFF = "Click ops are off on this AFK: an Admin at All clients turns them on in Settings.";

/**
 * What file_ask and show_ask_working refuse a click op with while click ops
 * are off (AFK-10228): a session spawned while they were on keeps the words
 * that offer one, and a click op filed now could never be approved.
 */
export const CLICK_OPS_OFF_REFUSAL = "Click ops are off on this AFK, so no click op can be approved: file the ask as steps the person follows, without click_op or settings.";
