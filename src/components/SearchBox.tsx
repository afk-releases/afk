"use client";

import { useState } from "react";
import { Search, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

/**
 * A list's search box (AFK-221): its words as typed, a clear button while it
 * holds any, and Escape to clear. Todos, Explorations and Journeys use it;
 * Backlog did until Up next on Activity retired it (AFK-3593). `value` is the
 * page's `?q=`, which Back or a link can change under the box.
 */
export default function SearchBox({
  value,
  onChange,
  placeholder = "Search refs and titles",
  label,
  className = "sm:mr-1 sm:w-60",
}: {
  value: string;
  onChange: (q: string) => void;
  /** Todos' own words (AFK-833), whose search reaches bodies too. */
  placeholder?: string;
  /** What a screen reader names the box: what it searches. */
  label: string;
  className?: string;
}) {
  const [text, setText] = useState(value);
  // Back, or a link, can change `?q=` under the box.
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    if (value.trim() !== text.trim()) setText(value);
  }
  function type(next: string) {
    setText(next);
    onChange(next);
  }
  return (
    <label className={`relative flex w-full items-center ${className}`}>
      <Search aria-hidden className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
      <Input
        type="search"
        value={text}
        onChange={(e) => type(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && text) {
            e.preventDefault();
            type("");
          }
        }}
        placeholder={placeholder}
        aria-label={label}
        className="pr-11 pl-8 lg:pr-8 [&::-webkit-search-cancel-button]:hidden"
      />
      {text && (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Clear the search"
          onClick={() => type("")}
          className="absolute right-0 text-muted-foreground lg:right-1"
        >
          <X />
        </Button>
      )}
    </label>
  );
}
