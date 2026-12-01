/*
 * afk's drive pace (AFK-412): the half of the drive cursor that runs beside
 * Playwright rather than in the page. Loaded as the product manager's
 * Playwright server's init-page (`playwright.json`), called once per tab
 * with the Playwright page.
 *
 * Playwright's own click moves the mouse and presses within a few
 * milliseconds, and slowMo does not separate them, so a cursor drawn from
 * mouse events (`cursor.js`) would land and press at once, too fast to
 * follow. So every Locator action that touches an element first moves the
 * mouse to the element's centre and waits while the cursor glides there
 * and settles. The real action then runs unchanged from the same point.
 * This is what "the cursor reaches each target before it acts" means, and
 * nobody has to ask for it per step.
 *
 * `fill` puts its whole text in at once, in one frame, so a person never
 * sees it typed (AFK-3686). So once the cursor rests on an editable field,
 * the text grows there a little at a time, at about `TYPE_CPS` characters a second and over `TYPE_MAX_MS` at
 * most, however long the text: emptied by `fill`, then each piece put in at
 * the caret by `insertText` while the field keeps the focus, so nothing
 * flashes selected. The real `fill` then runs as asked, so the field ends
 * exactly as `fill` leaves it, whatever reacts to each input.
 *
 * The patch is on Locator's shared prototype, installed once per process.
 * Anything that fails while approaching (no box yet, detached, off screen)
 * or typing falls through to the real action, which keeps its own waiting
 * and errors.
 */
const GLIDE_MS = 450; // cursor.js's transition
const SETTLE_MS = 350; // seen resting on the target before it acts
const TYPE_CPS = 30;
const TYPE_MAX_MS = 3000;
const ACTIONS = ["click", "dblclick", "tap", "hover", "fill", "check", "uncheck", "setChecked", "selectOption", "pressSequentially", "press"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function approach(locator) {
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 2000 });
    const box = await locator.boundingBox({ timeout: 2000 });
    if (!box) return;
    await locator.page().mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(GLIDE_MS + SETTLE_MS);
  } catch {
    // The real action reports whatever is wrong.
  }
}

/** The text growing in the field, prefix by prefix, before the real fill puts all of it there. */
async function typeOut(locator, fill, value) {
  if (typeof value !== "string") return;
  const chars = [...value];
  if (chars.length < 2) return;
  try {
    if (!(await locator.isEditable({ timeout: 1000 }))) return;
    const total = Math.min(TYPE_MAX_MS, (chars.length * 1000) / TYPE_CPS);
    const frames = Math.min(chars.length, Math.round((total * TYPE_CPS) / 1000));
    const keyboard = locator.page().keyboard;
    const focused = () => locator.evaluate((el) => el === document.activeElement || el.contains(document.activeElement), null, { timeout: 1000 });
    await fill.call(locator, "", { timeout: 2000 });
    let typed = 0;
    for (let i = 1; i < frames; i++) {
      if (!(await focused())) return;
      const upto = Math.round((chars.length * i) / frames);
      await keyboard.insertText(chars.slice(typed, upto).join(""));
      typed = upto;
      await sleep(total / frames);
    }
  } catch {
    // The real fill reports whatever is wrong.
  }
}

module.exports.default = async function pace({ page }) {
  const proto = Object.getPrototypeOf(page.locator("html"));
  if (proto.__afkPaced) return;
  proto.__afkPaced = true;
  for (const name of ACTIONS) {
    const original = proto[name];
    if (typeof original !== "function") continue;
    proto[name] = async function (...args) {
      await approach(this);
      if (name === "fill") await typeOut(this, original, args[0]);
      return original.apply(this, args);
    };
  }
};
