<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0072 A cell's egress gateway is the session pods' only way out, and holds their credentials" (109cb572-e0cd-44ce-9193-66d2ba27d4d7); change it there. -->

# 0072 A cell's egress gateway is the session pods' only way out, and holds their credentials

**Accepted**, AFK-1000, 15 Oct 2026. Part T4 of AFK-988's plan (Decided 3). It builds on [ADR 0071](0071-a-session-runs-as-a-sandbox-in-its-clients-cell-and-its-runner-pulls-from-the-hub-through-the-cells-agent.md) (sessions in cells) and AFK-990's verdict, which chose Envoy. AFK-870 settled the calls marked *(AFK-870)* on 15 Oct.

This page is the index. The ADR lives in the parts below, in `adr/0072/`, each short enough to read whole: the decision as accepted on 15 Oct 2026, and the amendments made since, in the order the ADR carried them. Edit the part, not this page.

- [The decision](0072/the-decision.md): status, context, the eleven numbered decisions (one gateway per cell, signed per-session tokens, tunnel or inspect, enforced lists, credentials through OpenBao, the Claude credential, the request log) and the consequences.
- [Amendments of 19 Oct: the cell's resolver, checks and builds behind the gateway, and run tokens kept off logs](0072/amendments-of-19-oct-the-cells-resolver-checks-and-builds-behind-the-gateway-and-run-tokens-kept-off-logs.md): AFK-1065, AFK-1457 (with AFK-1560, and the fenced BuildKit under Kata), AFK-1531 (with AFK-9774 and AFK-10183).
- [Amendments of 20 Oct: a fenced BuildKit per client, and a base list that only reads](0072/amendments-of-20-oct-a-fenced-buildkit-per-client-and-a-base-list-that-only-reads.md): AFK-1532, AFK-1561 (with the RUN steps' CA, AFK-1604 and AFK-2846).
- [Amendments of 20 Oct: a Do's own environment leaves through the gateway and resolves through the cell](0072/amendments-of-20-oct-a-dos-own-environment-leaves-through-the-gateway-and-resolves-through-the-cell.md): AFK-1562, AFK-1622.
- [Amendments of 23–28 Oct: one route set, and a slot per Claude and Bedrock account](0072/amendments-of-23-28-oct-one-route-set-and-a-slot-per-claude-and-bedrock-account.md): AFK-1887 (23 Oct), AFK-2758 (27 Oct), AFK-3059 (28 Oct).
