"use client";

import { useState } from "react";
import type { PersonState } from "@/lib/domain/person-state";
import type { Sender } from "./useWrite";

/*
 * A person's state presses (AFK-14300): what each sends, and the one write
 * the control, the box and the dialogs each send it through.
 */

/** Which control: an Ask's, a Guest's own Ask's (Not started, On it and Can't do this… alone), or a request's (its raising is its On it). */
export type StateMode = "ask" | "guest" | "request";

/** What a press sends under `person`, as `readPress` reads it. */
export type Press =
  | { set: "not_started" | "on_it" | "done_my_part" }
  | { set: "blocked"; on: "person"; person: string; why: string }
  | { set: "blocked"; on: "team"; team: string; request?: string; words?: string };

/** A state press's one write: its word while afk answers, why afk refused it, and the state afk wrote, handed on. */
export function useStatePress(send: Sender | null, onSaved: (person: PersonState | null) => void) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function press(person: Press): Promise<boolean> {
    if (!send) return false;
    setSaving(true);
    setError(null);
    const res = await send<{ person: PersonState | null }>({ body: { person } });
    setSaving(false);
    if (!res.ok) {
      setError(res.line);
      return false;
    }
    onSaved(res.data.person);
    return true;
  }
  return { saving, error, press };
}
