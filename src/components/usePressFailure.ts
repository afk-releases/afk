"use client";

import { useCallback, useState } from "react";
import { pressFailure } from "@/lib/client-data";
import type { Sent } from "@/lib/write-gate";

/**
 * A press's failure line, for a press that says what it is doing until afk
 * answers (AFK-11246): `saying` sends the press, clearing the last press's
 * line as it goes, and words a refusal, or a request that never reached
 * afk, in `pressFailure`'s words, led by `what`. The region draws `failure`
 * beside the control, or inside the dialog that holds it, through
 * `PressRefusal`, as `role="alert"`, until the press is made again or the
 * region unmounts; never in the browser's `alert()`.
 */
export function usePressFailure(): {
  failure: string | null;
  saying: <T>(what: string, sent: Promise<Sent<T>>) => Promise<Sent<T>>;
} {
  const [failure, setFailure] = useState<string | null>(null);
  const saying = useCallback(async <T,>(what: string, sent: Promise<Sent<T>>) => {
    setFailure(null);
    const res = await sent;
    setFailure(failureOf(what, res));
    return res;
  }, []);
  return { failure, saying };
}

/** A press's answer as its failure line, led by `what`, or null where afk took it (AFK-11246). */
export function failureOf(what: string, res: Sent<unknown>): string | null {
  return res.ok ? null : pressFailure(what, res);
}

/** A press's answer handed on once the read it starts has landed, so its act's word stands until the region can draw the result (AFK-11246). */
export async function readAfter<T>(sent: Promise<T>, read: () => unknown): Promise<T> {
  const res = await sent;
  await read();
  return res;
}
