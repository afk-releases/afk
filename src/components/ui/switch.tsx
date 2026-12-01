"use client"

import { Switch as SwitchPrimitive } from "@base-ui/react/switch"

import { cn } from "@/lib/utils"

function Switch({
  className,
  size = "default",
  ...props
}: SwitchPrimitive.Root.Props & {
  size?: "sm" | "default"
}) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        "peer group/switch relative inline-flex shrink-0 items-center rounded-full border border-transparent transition-all outline-none group-has-[:focus-visible]/field-label:border-transparent group-has-[:focus-visible]/field-label:ring-0 after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-[size=default]:h-[18.4px] data-[size=default]:w-[32px] data-[size=sm]:h-[14px] data-[size=sm]:w-[24px] dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-checked:bg-primary data-unchecked:bg-input dark:data-unchecked:bg-input/80 data-disabled:cursor-not-allowed data-disabled:opacity-50",
        // Below lg its box is 44pt (AFK-2089) and its track as drawn: the
        // track is the padding box, the desk's 1px inset kept as padding,
        // inside a transparent border the fill stays out of, which a negative
        // margin gives back. The focus ring rings the box.
        "max-lg:box-content max-lg:bg-clip-padding max-lg:p-px max-lg:border-transparent max-lg:focus-visible:border-transparent max-lg:aria-invalid:border-transparent",
        "data-[size=default]:max-lg:h-[16px] data-[size=default]:max-lg:w-[30px] data-[size=default]:max-lg:-mx-1.5 data-[size=default]:max-lg:-my-[13px] data-[size=default]:max-lg:border-x-[6px] data-[size=default]:max-lg:border-y-[13px]",
        "data-[size=sm]:max-lg:h-[12px] data-[size=sm]:max-lg:w-[22px] data-[size=sm]:max-lg:-mx-2.5 data-[size=sm]:max-lg:-my-[15px] data-[size=sm]:max-lg:border-x-[10px] data-[size=sm]:max-lg:border-y-[15px]",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none block rounded-full bg-background ring-0 transition-transform group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3 group-data-[size=default]/switch:data-checked:translate-x-[calc(100%-2px)] group-data-[size=sm]/switch:data-checked:translate-x-[calc(100%-2px)] dark:data-checked:bg-primary-foreground group-data-[size=default]/switch:data-unchecked:translate-x-0 group-data-[size=sm]/switch:data-unchecked:translate-x-0 dark:data-unchecked:bg-foreground"
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
