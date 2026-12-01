import { useSyncExternalStore } from "react";

const query = () => (typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 1023.98px)") : null);

/**
 * Below `lg`, where controls are 44pt and a page takes its phone form: a C4
 * part opens a sheet, and a ref's page is a summary (AFK-3454). False on the
 * server and through hydration, so the first paint is the desk's.
 */
export function useBelowLg(): boolean {
  return useSyncExternalStore(
    (on) => {
      const mq = query();
      mq?.addEventListener("change", on);
      return () => mq?.removeEventListener("change", on);
    },
    () => query()?.matches ?? false,
    () => false,
  );
}

/** The same, read now, outside a render: an effect deciding where a phone-only page goes. */
export function belowLgNow(): boolean {
  return query()?.matches ?? false;
}
