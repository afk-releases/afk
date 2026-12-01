"use client";

import { useCallback, useState } from "react";
import { useDetail } from "@/lib/client-data";
import type { RoleScope } from "@/lib/domain/jobs";
import type { Writer } from "@/lib/write-gate";
import type { StoredCard } from "@/lib/domain/cards";
import { cardPress, type CardPress } from "@/lib/card-press";

/** A stored card's answer: the labels picked, any "Other" text, any note beside a command's or a proposal's answer. */
export interface StoredAnswer {
  labels: string[];
  otherText?: string;
  note?: string;
}

/**
 * A session's stored cards (AFK-588): questions, commands (AFK-890) and
 * proposals (AFK-891) it raised in a turn the user did not start, waiting off
 * the session rather than holding it, and answered by id. The one place their
 * answers are sent from (AFK-1108), through its caller's `useWriter` at the
 * session's scope (AFK-2771).
 *
 * `here` says the answer was given on the session's own page. `answer`
 * resolves to what became of the press (`CardPress`, AFK-1566) once the cards
 * have been read again: an approval card is its group's alone, and the server
 * refuses anyone else saying who may (AFK-1040, AFK-1041).
 */
export function useStoredCards(sessionId: string, { here, writer, scope }: { here: boolean; writer: Writer; scope: RoleScope | null }) {
  const { data, refresh, missing, failure } = useDetail<{ questions: StoredCard[]; queued: string | null }>(
    `/api/sessions/${sessionId}/stored-questions`,
  );
  const [sending, setSending] = useState<string | null>(null);
  const answer = useCallback(
    async (id: string, { labels, otherText, note }: StoredAnswer): Promise<CardPress> => {
      // Its caller's writer, at the session's scope: a reader the route refuses is sent nothing (AFK-2771).
      const send = writer("POST", `/api/questions/${encodeURIComponent(id)}/answer`, scope);
      if (!send) return "failed";
      setSending(id);
      const press: CardPress = cardPress(
        await send<{ error?: string }>({
          body: {
            labels,
            ...(otherText !== undefined ? { otherText } : {}),
            ...(note ? { note } : {}),
            here,
          },
        }),
      );
      await refresh().catch(() => {});
      setSending((s) => (s === id ? null : s));
      return press;
    },
    [here, refresh, writer, scope],
  );
  // `loaded` tells "none stored" from "not read yet", which a card's kept draft is pruned on (AFK-3092).
  // `read` says the slot may be drawn from `stored` at all: an answer, or a 404 that holds none (AFK-8507),
  // and `failure` why a first read failed, as `useDetail` has it.
  const loaded = Array.isArray(data?.questions);
  return { stored: data?.questions ?? [], loaded, read: data !== null || missing, failure, queued: data?.queued ?? null, sending, answer };
}
