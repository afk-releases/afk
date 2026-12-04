import { useSyncExternalStore } from "react";

/**
 * `usePathname` for a test, read from the window's own location, so a
 * component that moves the address with `history.pushState` and
 * `replaceState`, as Next follows them, draws what the new address says.
 * `watchHistory` wraps both and listens for `popstate`; its return undoes it.
 */
const listeners = new Set<() => void>();

export function usePathnameOfLocation(): string {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => window.location.pathname,
  );
}

export function watchHistory(): () => void {
  const { pushState, replaceState } = window.history;
  const tell = () => listeners.forEach((l) => l());
  window.history.pushState = function (...args: Parameters<History["pushState"]>) {
    pushState.apply(window.history, args);
    tell();
  };
  window.history.replaceState = function (...args: Parameters<History["replaceState"]>) {
    replaceState.apply(window.history, args);
    tell();
  };
  window.addEventListener("popstate", tell);
  return () => {
    window.history.pushState = pushState;
    window.history.replaceState = replaceState;
    window.removeEventListener("popstate", tell);
  };
}
