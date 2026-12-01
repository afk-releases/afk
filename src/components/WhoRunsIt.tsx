"use client";

import { CHOICE_INPUT, RadioDot } from "@/components/ChoiceMark";

/** Who runs a new product (AFK-2647): afk, or a team of the client's own. */
export type Runner = "afk" | "team";

const CHOICES: { value: Runner; title: string; says: string }[] = [
  { value: "afk", title: "afk", says: "afk lands into the product's repos, and keeps the todos and documents." },
  {
    value: "team",
    title: "Another team",
    says: "afk reads it and files in the team's own tracker and wiki. It never lands into it.",
  },
];

/**
 * New product's *Who runs it* (AFK-2647, board 1 of AFK-2418's design): two
 * choices side by side, each a whole card to press, stacked below `sm`.
 * Native radios, so the keyboard and a screen reader get a radio group as
 * they expect, each stretched over its card so its target is the card's
 * (AFK-6858).
 */
export default function WhoRunsIt({ value, onChange }: { value: Runner; onChange: (runner: Runner) => void }) {
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="mb-1 text-xs text-muted-foreground">Who runs it</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {CHOICES.map((c) => (
          <label
            key={c.value}
            className={`relative flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 ${
              value === c.value ? "border-primary bg-primary-soft" : "border-border hover:bg-muted"
            }`}
          >
            <input
              type="radio"
              name="who-runs-it"
              value={c.value}
              checked={value === c.value}
              onChange={() => onChange(c.value)}
              className={CHOICE_INPUT}
            />
            <RadioDot className="mt-0.5" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium">{c.title}</span>
              <span className="text-xs text-muted-foreground">{c.says}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
