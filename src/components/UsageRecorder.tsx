"use client";

import { useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import {
  USAGE_TARGETS,
  VALUE_ROLES,
  actionName,
  controlRole,
  routePattern,
  viewportClass,
} from "@/lib/usage";

/**
 * The browser's half of the UI usage record (AFK-660): a row per page view
 * and per UI action, so TODO-73's cut is made on evidence. What a row may
 * say is `src/lib/usage.ts`'s business; this only notices and sends.
 *
 * **One listener, at the root**, in the capture phase so a handler that
 * stops propagation cannot hide a press from it. It records menu items,
 * buttons, tabs, switches and checkboxes wherever they are, so a control
 * added or removed later needs no wiring of its own. Links are not
 * actions: where one goes is the next page view.
 *
 * **A page view is a change of route pattern**, not of URL: picking another
 * doc in a tree rewrites `?doc=` but stays on the same view, and is not a
 * second visit to it.
 *
 * Fire and forget. A row lost to a dropped request costs a count, never a
 * click, so nothing here retries or reports.
 */
function send(body: Record<string, string>) {
  try {
    void fetch("/api/usage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, viewport: viewportClass() }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // A browser without fetch keepalive, or one mid-unload: the row is lost.
  }
}

export default function UsageRecorder() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const route = routePattern(pathname, search);
  const last = useRef<string | null>(null);
  // Read by the click listener, which is attached once.
  const current = useRef(route);

  useEffect(() => {
    current.current = route;
    if (last.current === route) return;
    last.current = route;
    send({ kind: "view", route });
  }, [route]);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target.closest(USAGE_TARGETS) : null;
      if (!target) return;
      if (target.matches(":disabled, [aria-disabled=true], [data-disabled]")) return;
      const role = controlRole(target);
      const label =
        target.getAttribute("aria-label") ??
        (VALUE_ROLES.has(role) ? null : ((target as HTMLElement).innerText ?? target.textContent));
      send({
        kind: "action",
        // Where it was pressed: a click that navigates has not moved yet.
        route: current.current,
        action: actionName(role, target.getAttribute("data-usage"), label),
      });
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  return null;
}
