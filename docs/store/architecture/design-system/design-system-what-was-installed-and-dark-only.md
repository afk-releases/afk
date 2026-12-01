<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: what was installed, and dark-only" (f34e0469-6556-4ab7-b012-ae9091caf5a6); change it there. -->

# Design system: what was installed, and dark-only

## What was installed

`npx shadcn@latest init -b base -t next -p nova` plus
`button input textarea select dialog card badge label separator tabs switch
checkbox`, later `dropdown-menu popover` (TODO-84), later still `sidebar`
(TODO-87), which brought `sheet skeleton tooltip` and the `use-mobile` hook
with it, then `breadcrumb` (TODO-86, removed with the header trail by
AFK-984), `context-menu` (AFK-225), and `combobox` (AFK-2857).

**`combobox.tsx` is taken from `shadcn view combobox`**, the base-nova entry,
adapted as `context-menu.tsx` was and cut down: its import of `cn` pointed at
`@/lib/utils`, its `IconPlaceholder` glyphs dropped, and its chips and its
input group left out, since afk has neither `input-group` nor a multi-select.
`ComboboxTrigger` renders no chevron of its own, because its one caller
renders its own trigger, and `ComboboxInput` is a bare field to put inside
the popup. The popup takes `popover.tsx`'s ground and ring.

**The CLI's `context-menu` for `base-nova` is broken as shipped**: it imports
`cn` from a package called `cn` and lists `cn` as a dependency, so `shadcn add`
fails trying to `pnpm add cn`. `shadcn add context-menu --view
src/components/ui/context-menu.tsx` prints the generated file without
installing; it was taken from there with the import pointed at `@/lib/utils`. New dependencies: `@base-ui/react`, `lucide-react`,
`class-variance-authority`, `clsx`, `tailwind-merge`, `tw-animate-css`, and
`shadcn` itself (dev-only, for re-running the CLI).

**One file in `components/ui/` did not come from the CLI.** `preview-card.tsx`
(AFK-136) wraps Base UI's `PreviewCard`, which the registry has no entry for,
written as a line-for-line copy of `popover.tsx`'s three parts with the popup's
class list unchanged. It is in `ui/` because it is a surface primitive rather
than a feature, and re-running the CLI will not overwrite it — but nor will the
CLI ever regenerate it, so a future change to `popover.tsx`'s popup classes has
to be carried across by hand.

The app is **dark-only**. The palette lives in `:root` with no light
counterpart; `<html class="dark">` exists only so the `dark:` refinements the
generated components carry actually apply.
