"use client"

import { Radio } from "@base-ui/react/radio"
import { RadioGroup } from "@base-ui/react/radio-group"
import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

/**
 * A list of exclusive choices, one to a row (AFK-10867): four or five
 * answers an Ask's step takes, which don't fit the segmented control's row
 * on a phone. A radio group on Base UI's Radio, as `Segmented` is, so the
 * arrow keys move the choice behind one Tab stop; each row is 44pt below lg
 * (Q8) and 32px from lg, drawn as a bordered list with a dot that fills
 * when chosen. `value` is "" while nothing is chosen. `render` draws a row
 * from its option where the row is more than its words (AFK-14975: a person
 * with an avatar and a role); the option stays the value a press reports.
 */
function RadioList({
  label,
  options,
  value,
  onChange,
  disabled = false,
  className,
  render,
}: {
  label: string
  options: readonly string[]
  value: string
  onChange: (v: string) => void
  disabled?: boolean
  className?: string
  render?: (option: string) => ReactNode
}) {
  return (
    <RadioGroup
      data-slot="radio-list"
      aria-label={label}
      value={value}
      disabled={disabled}
      onValueChange={(v) => onChange(v as string)}
      className={cn("flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border", className)}
    >
      {options.map((option) => (
        <Radio.Root
          key={option}
          value={option}
          className="group/radio flex min-h-11 w-full cursor-pointer items-center gap-3 px-3 text-left text-sm text-foreground outline-none select-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50 data-checked:bg-primary-soft data-disabled:cursor-default data-disabled:opacity-60 lg:min-h-8"
        >
          <span
            aria-hidden
            className="flex size-4 shrink-0 items-center justify-center rounded-full border border-muted-foreground group-data-checked/radio:border-primary"
          >
            <Radio.Indicator className="size-2 rounded-full bg-primary" />
          </span>
          {render ? render(option) : option}
        </Radio.Root>
      ))}
    </RadioGroup>
  )
}

export { RadioList }
