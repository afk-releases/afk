/*
 * afk's drive cursor (AFK-412): a visible pointer for a journey driven at
 * rehearsal, so its recording (AFK-519) shows where each step acts.
 *
 * Loaded two ways, and written for both:
 *  - As a Playwright init script. The product manager's own Playwright MCP
 *    server runs it in every page (`playwright.json`'s initScript), and
 *    `pace.cjs` moves the mouse to each target and waits before acting, so
 *    the ring glides there, rests, and pulses on the press. Nothing is
 *    called per step.
 *  - Evaluated into a page that no real mouse reaches, such as a WKWebView
 *    in the Simulator over its web inspector (AFK-413's route). There the
 *    driver calls `__afkCursor.moveTo(x, y)`, waits about the glide, taps
 *    with idb, and calls `__afkCursor.tap(x, y)` for the pulse.
 *
 * Idempotent: evaluating it twice leaves one cursor. pointer-events:none and
 * aria-hidden keep it out of hit-testing and out of accessibility snapshots,
 * and it fades once idle, so a still taken after the drive settles is clean.
 * Coordinates are the page's CSS pixels, relative to the viewport.
 */
(() => {
  if (window.__afkCursor) return;

  const GLIDE_MS = 450;
  const IDLE_FADE_MS = 2500;
  const KEY = "__afkCursorAt";

  let el = null;
  let fadeTimer = null;
  let at = null;
  try {
    at = JSON.parse(sessionStorage.getItem(KEY) || "null");
  } catch {}

  function ensure() {
    if (el && el.isConnected) return el;
    const root = document.documentElement;
    if (!root) return null;
    el = document.createElement("div");
    el.setAttribute("aria-hidden", "true");
    el.setAttribute("data-afk-cursor", "");
    el.style.cssText = [
      "position:fixed",
      "left:0",
      "top:0",
      "width:26px",
      "height:26px",
      "margin:-13px 0 0 -13px",
      "border-radius:50%",
      "border:3px solid #f43f5e",
      "background:rgba(244,63,94,.18)",
      "box-shadow:0 0 0 2px rgba(255,255,255,.9),0 2px 8px rgba(0,0,0,.35)",
      "pointer-events:none",
      "z-index:2147483647",
      "opacity:0",
      `transition:transform ${GLIDE_MS}ms cubic-bezier(.3,.7,.3,1),opacity .2s`,
    ].join(";");
    if (at) el.style.transform = `translate(${at.x}px,${at.y}px)`;
    root.appendChild(el);
    return el;
  }

  function show() {
    const c = ensure();
    if (!c) return null;
    c.style.opacity = "1";
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
      if (el) el.style.opacity = "0";
    }, IDLE_FADE_MS);
    return c;
  }

  function moveTo(x, y) {
    const c = show();
    if (!c) return;
    at = { x, y };
    try {
      sessionStorage.setItem(KEY, JSON.stringify(at));
    } catch {}
    c.style.transform = `translate(${x}px,${y}px)`;
  }

  function tap(x, y) {
    if (x !== undefined && y !== undefined && (!at || at.x !== x || at.y !== y)) moveTo(x, y);
    const c = show();
    if (!c) return;
    c.animate(
      [
        { boxShadow: "0 0 0 2px rgba(255,255,255,.9),0 0 0 0 rgba(244,63,94,.7)" },
        { boxShadow: "0 0 0 2px rgba(255,255,255,.9),0 0 0 18px rgba(244,63,94,0)" },
      ],
      { duration: 500, easing: "ease-out" },
    );
  }

  window.__afkCursor = { moveTo, tap };

  const opts = { capture: true, passive: true };
  window.addEventListener("mousemove", (e) => moveTo(e.clientX, e.clientY), opts);
  window.addEventListener("mousedown", (e) => tap(e.clientX, e.clientY), opts);
  // A fill focuses its field without moving the mouse: glide there too.
  window.addEventListener(
    "focusin",
    (e) => {
      const t = e.target;
      if (!(t instanceof Element) || t === document.body) return;
      const r = t.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      const x = r.left + Math.min(r.width / 2, 24);
      const y = r.top + r.height / 2;
      if (at && Math.abs(at.x - x) < r.width / 2 && Math.abs(at.y - y) < r.height / 2) return;
      moveTo(x, y);
    },
    opts,
  );
})();
