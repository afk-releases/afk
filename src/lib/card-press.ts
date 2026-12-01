/**
 * What became of a press on a permission, proposal or command card (AFK-1566),
 * live or stored, so the card knows whether to stay locked:
 *
 * - `sent`: the answer took. The card stays locked, reading "Sending…", until
 *   it leaves its slot — on a live card the POST returns before the
 *   transcript event that resolves it.
 * - `held`: an approval was recorded and more are needed (AFK-1041's 202). The
 *   card stays in its slot and unlocks, its approval lines drawn again.
 * - `gone`: the server no longer held it (a 409, AFK-703).
 * - `failed`: any other status, or no answer at all.
 * - `{ refused }`: refused for who pressed (a 403, AFK-1040), saying who may.
 */
export type CardPress = "sent" | "held" | "gone" | "failed" | { refused: string };

/** A POST's response as a `CardPress`, for the statuses every answer route shares. */
export function cardPress(res: { ok: boolean; status: number; data: { error?: string } | null }): CardPress {
  if (res.status === 202) return "held";
  if (res.ok) return "sent";
  if (res.status === 409) return "gone";
  if (res.status === 403) return { refused: res.data?.error ?? "afk refused that answer" };
  return "failed";
}
