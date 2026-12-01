"use client"

import { Radio } from "@base-ui/react/radio"
import { RadioGroup } from "@base-ui/react/radio-group"

import { cn } from "@/lib/utils"

/**
 * A row of exclusive choices that sets a form's value (AFK-2442): a radio
 * group, so the arrow keys move the choice behind one Tab stop, drawn as a
 * muted track with the chosen one raised. Below lg each choice is 44pt tall
 * and wide (Q8); a tab list switches panels, so it is not this. The choices
 * share the row equally from one basis, none narrower than its longest word
 * (a flex item's automatic minimum), so a row that can't hold every word
 * takes a second line between choices (AFK-8423).
 */
function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
}: {
  label: string
  options: readonly (readonly [T, string])[]
  value: T
  onChange: (v: T) => void
  className?: string
}) {
  return (
    <RadioGroup
      data-slot="segmented"
      aria-label={label}
      value={value}
      onValueChange={(v) => onChange(v as T)}
      className={cn("flex flex-wrap gap-y-[3px] rounded-lg bg-muted p-[3px]", className)}
    >
      {options.map(([v, text]) => (
        <Radio.Root
          key={v}
          value={v}
          className="flex min-h-11 grow basis-11 cursor-pointer items-center justify-center rounded-md px-2 text-center text-xs text-muted-foreground transition-colors outline-none select-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:bg-background data-checked:text-foreground data-checked:shadow-sm lg:min-h-8 lg:basis-0"
        >
          {text}
        </Radio.Root>
      ))}
    </RadioGroup>
  )
}

export { Segmented }
