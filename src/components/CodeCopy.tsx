"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { Check, Copy, TextSelect } from "lucide-react";
import { Button } from "@/components/ui/button";

/** How long the press reads Copied or Selected after it is pressed. */
export const COPY_SHOWN_MS = 2000;

/**
 * Copy beside a fenced block (AFK-10864). It puts the block's text on the
 * clipboard exactly and reads Copied for two seconds. Where the clipboard
 * refuses, as it does outside a secure context, it selects the block's text
 * and reads Selected, so the person copies it with their own keys. Its name
 * holds the word it shows (WCAG 2.5.3), and a polite live region says the
 * change, since a focused button's new name isn't reliably announced.
 *
 * 26px tall at the desk and 44pt below `lg`, where it fills the block's
 * height beside it.
 */
export default function CodeCopy({ text, block }: { text: string; block: RefObject<HTMLElement | null> }) {
  const [shown, setShown] = useState<"Copied" | "Selected" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  function show(word: "Copied" | "Selected") {
    setShown(word);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setShown(null), COPY_SHOWN_MS);
  }

  async function press() {
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
      show("Copied");
    } catch {
      const el = block.current;
      const selection = typeof window === "undefined" ? null : window.getSelection();
      if (el && selection) selection.selectAllChildren(el);
      show("Selected");
    }
  }

  const Icon = shown === "Copied" ? Check : shown === "Selected" ? TextSelect : Copy;
  return (
    <div className="code-copy flex shrink-0 p-[3px] max-lg:self-stretch max-lg:border-l max-lg:border-border max-lg:p-0">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={shown ?? "Copy code"}
        className={`lg:h-[26px] max-lg:h-auto max-lg:min-h-11 max-lg:self-stretch max-lg:rounded-none max-lg:rounded-r-[7px] ${shown === "Copied" ? "text-success hover:text-success" : "text-muted-foreground"}`}
        onClick={() => void press()}
      >
        <Icon aria-hidden />
        {shown ?? "Copy"}
      </Button>
      <span role="status" aria-live="polite" className="sr-only">
        {shown ?? ""}
      </span>
    </div>
  );
}
