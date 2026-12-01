/**
 * Whose gateway log a product's Security lead may read with
 * `read_gateway_log` (AFK-1003, widened by AFK-1456): its own product's
 * rows, or one of its own client's client-level sessions, which belong to no
 * product, read by client. Never another client's. A guardrail file
 * (`.afk/guardrails.yaml`): a loosening here would leak another client's
 * log, so it is held.
 *
 * Self-contained: the caller looks the session up, and this decides from
 * what it is given.
 */
export type GatewayLogReach =
  | { sessionId: string; productId: string }
  | { sessionId: string; clientId: string }
  | { refused: string };

export function gatewayLogReach(
  lead: { productId: string; clientId: string },
  sessionId: string,
  session: { altitude: string; attachId: string } | null,
): GatewayLogReach {
  if (session?.altitude === "client") {
    if (session.attachId === lead.clientId) return { sessionId, clientId: lead.clientId };
    return { refused: "read_gateway_log reads this product's sessions and the client-level sessions of its own client, never another client's" };
  }
  // Anything else is read by product, so another product's rows never come
  // back whatever the session is.
  return { sessionId, productId: lead.productId };
}
