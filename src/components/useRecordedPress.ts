"use client";

import { useEffect, useRef, useState } from "react";
import { pressFailure } from "@/lib/client-data";
import type { Sent } from "@/lib/write-gate";

/** A value pressed, and whether afk has answered its write. */
type Held<T> = { value: T; answered: boolean };

/** Whether the press standing now is the one afk just took, or back at its value: a later press back to what afk holds needs no write of its own. */
function settles<T>(now: Held<T> | null, sent: Held<T>): boolean {
  return now === sent || (now !== null && Object.is(now.value, sent.value));
}

/**
 * A press afk only records, as a stepper on a ceiling or a schedule is
 * (AFK-11245, the UX standard's *A press afk only records draws its result
 * at once*). `press` draws the value at once and sends it. A press while a
 * write is out is drawn too and sent once that write returns, the latest
 * alone in the place of any between, so afk ends holding what `shown`
 * draws, and the control never locks. The drawn value stands over every
 * read until afk has answered and either `stored` agrees or the read
 * `onAnswered` starts has landed, so a nudge or a poll that began before
 * the answer never puts the earlier value back. A refusal puts back what
 * afk last answered and words it in `failure`, which the control draws
 * beside it as `role="alert"`.
 *
 * `send` is null or undefined for a reader who may not set the value: a
 * press then only draws, as a Viewer's move through a deck does, until
 * `stored` reaches it.
 */
export function useRecordedPress<T>(
  stored: T,
  send: ((next: T) => Promise<Sent<unknown>>) | null | undefined,
  what: string,
  onAnswered?: () => unknown,
): { shown: T; press: (next: T) => void; failure: string | null } {
  const [wanted, setWanted] = useState<Held<T> | null>(null);
  // The press as it stands now, ahead of React's redraw, which the write loop reads.
  const wantedNow = useRef<Held<T> | null>(null);
  const out = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  const want = (next: Held<T> | null) => {
    wantedNow.current = next;
    setWanted(next);
  };
  const drop = (held: Held<T>) => {
    if (wantedNow.current === held) want(null);
  };

  // Answered, and the store agrees: the store draws it from here.
  useEffect(() => {
    if (wanted?.answered && Object.is(wanted.value, stored)) drop(wanted);
  }, [wanted, stored]);

  /** Sends each press in turn until none is left, and returns the last afk took; a refusal puts that back. */
  async function sendAll(sender: (next: T) => Promise<Sent<unknown>>): Promise<Held<T> | null> {
    let answered: Held<T> | null = null;
    for (let w = wantedNow.current; w && !w.answered; w = wantedNow.current) {
      const res = await sender(w.value);
      if (!res.ok) {
        // Back to what afk last answered: this run's last write it took, or the store.
        want(answered);
        setFailure(pressFailure(what, res));
        return answered;
      }
      answered = { value: w.value, answered: true };
      if (settles(wantedNow.current, w)) want(answered);
    }
    return answered;
  }

  /**
   * A read begun after afk's answer: once it lands, the store draws what afk
   * holds. One that can't be awaited leaves the value drawn until the store
   * agrees.
   */
  async function readAfter(answered: Held<T> | null) {
    if (!answered || wantedNow.current !== answered) return;
    const read = onAnswered?.();
    if (!(read instanceof Promise)) return;
    await read.catch(() => {});
    drop(answered);
  }

  async function write(sender: (next: T) => Promise<Sent<unknown>>) {
    out.current = true;
    let answered: Held<T> | null = null;
    try {
      answered = await sendAll(sender);
    } finally {
      out.current = false;
    }
    await readAfter(answered);
  }

  function press(next: T) {
    setFailure(null);
    // With no sender nothing is written, so the press is held only until the store reaches it, as an answered one is.
    want({ value: next, answered: !send });
    if (send && !out.current) void write(send);
  }

  const shown = wanted ? wanted.value : stored;
  return { shown, press, failure };
}
