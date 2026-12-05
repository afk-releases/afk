"use client"

import * as React from "react"

/**
 * The page beneath a modal made `inert` (AFK-13161). Base UI's Dialog hides
 * the page from a screen reader with `aria-hidden` and guards the popup's
 * ends, but never makes the page inert, and Tab past the popup's last control
 * reached the page beneath in Chromium. So the dialog and sheet primitives,
 * and C4Frame's own Full screen, make every sibling of the modal and of each
 * of its ancestors up to `body` inert while it is up.
 *
 * Holds are counted per element, so two modals that overlap, as the
 * Switcher's sheet closing while New client's dialog opens, let go of the
 * page only once both have. An element some other code made inert is left as
 * it is, and isn't given back.
 */

const holds = new Map<HTMLElement, number>()

function hold(el: HTMLElement) {
  const n = holds.get(el)
  if (n !== undefined) holds.set(el, n + 1)
  else if (!el.inert) {
    holds.set(el, 1)
    el.inert = true
  }
}

function release(el: HTMLElement) {
  const n = holds.get(el)
  if (n === undefined) return
  if (n > 1) return void holds.set(el, n - 1)
  holds.delete(el)
  el.inert = false
}

const onThePage = (node: Element): node is HTMLElement => node instanceof HTMLElement && node.tagName !== "SCRIPT"

/** Every element beside `el` and beside each of its ancestors, up to `body`. */
function besides(el: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = []
  for (let at = el; at !== document.body && at.parentElement; at = at.parentElement) {
    const here = at
    out.push(...[...at.parentElement.children].filter((sibling) => sibling !== here).filter(onThePage))
  }
  return out
}

/** Makes everything beside `el`, up to `body`, inert, and returns what gives it back. */
export function inertBeneath(el: HTMLElement): () => void {
  // One some other code made inert is left to it.
  const made = besides(el).filter((sibling) => holds.has(sibling) || !sibling.inert)
  for (const sibling of made) hold(sibling)
  return () => {
    for (const sibling of made) release(sibling)
  }
}

/**
 * A callback ref for a Base UI popup: the page beside the popup's portal is
 * inert while the popup is mounted. The portal holds the backdrop and Base
 * UI's focus guards beside the popup, so the walk starts there and a press on
 * the backdrop still closes the dialog.
 */
function inertBesidePortal(popup: HTMLElement) {
  return inertBeneath(popup.closest<HTMLElement>("[data-base-ui-portal]") ?? popup)
}

/** That callback ref, merged with the caller's own and stable while it is. */
export function useInertPopupRef(ref: React.Ref<HTMLDivElement> | undefined) {
  return React.useCallback(
    (popup: HTMLDivElement | null) => {
      if (!popup) return
      const set = (node: HTMLDivElement | null) => {
        if (typeof ref === "function") ref(node)
        else if (ref) ref.current = node
      }
      set(popup)
      const undo = inertBesidePortal(popup)
      return () => {
        undo()
        set(null)
      }
    },
    [ref]
  )
}
