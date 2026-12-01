import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GUARDRAILS_PATH, guardedAmong, parseGuardrails } from "./manifest";

describe("afk's own guardrail manifest", () => {
  const patterns = parseGuardrails(readFileSync(GUARDRAILS_PATH, "utf8"));

  it("holds auth and permission code, which is always the user's (AFK-1284)", () => {
    const auth = [
      "src/proxy.ts",
      "src/lib/sign-in.ts",
      "src/lib/id-token.ts",
      "src/app/api/auth/callback/route.ts",
      "src/lib/route-manifest.ts",
      "src/lib/scope-of.ts",
      "k8s/afk-pg/history-grants.sql",
      "src/lib/runner-pipes.ts",
      "src/lib/cells/runner-in-cell.ts",
      "deploy/hub/chart/templates/door.yaml",
    ];
    expect(guardedAmong(auth, patterns)).toEqual(auth);
  });

  it("holds design links, cell and Mac tokens, a client's grants and what a pod holds (AFK-1371)", () => {
    const auth = [
      "src/lib/design-links.ts",
      "src/lib/design-origin.ts",
      "src/lib/cells/tokens.ts",
      "src/lib/cells/joining.ts",
      "src/lib/mac-service/tokens.ts",
      "src/lib/mac-service/joining.ts",
      "src/lib/dial-out/identity.ts",
      "src/lib/reach.ts",
      "src/lib/history/reach.ts",
      "src/lib/store/reach.ts",
      "src/app/api/clients/[id]/grants/route.ts",
      "src/app/api/clients/[id]/grants/[grant]/route.ts",
      "src/lib/gateway/token.ts",
      "src/lib/gateway/revocations.ts",
      "src/lib/cells/pod-boot.ts",
      "src/app/api/runner/boot/route.ts",
      "src/lib/cells/certificates.ts",
    ];
    expect(guardedAmong(auth, patterns)).toEqual(auth);
  });

  it("holds transcript redaction's rules, but not how a placeholder reads (AFK-1471)", () => {
    const redaction = ["src/lib/redaction.ts", "src/lib/redaction-rules.ts"];
    expect(guardedAmong([...redaction, "src/lib/redaction-mark.ts"], patterns)).toEqual(redaction);
  });

  it("holds the deciders listed files reached unheld: roles, sight, the DCO gate, delivery windows and targets (AFK-2036)", () => {
    const deciders = [
      "src/lib/roles.ts",
      "src/lib/access.ts",
      "src/lib/dco.ts",
      "src/lib/delivery/window.ts",
      "src/lib/delivery/targets-gate.ts",
      "src/lib/cells/http.ts",
      "src/lib/gateway/environment-driver.ts",
    ];
    expect(guardedAmong(deciders, patterns)).toEqual(deciders);
  });

  it("holds the push namespace's scope, grant and hook, but not the git route or remote (AFK-2257)", () => {
    const push = ["src/lib/push-scope.ts", "src/lib/push-hook.ts"];
    expect(guardedAmong([...push, "src/lib/git-remote.ts", "src/app/git/[...path]/route.ts"], patterns)).toEqual(push);
  });

  it("holds what names a Kiro call for its gates and the engine that answers it, but not the wire (AFK-6830)", () => {
    const kiro = ["src/lib/kiro-tools.ts", "src/lib/kiro-convert.ts", "src/lib/kiro-engine.ts", "src/lib/guardrails/acp-hooks.ts"];
    expect(guardedAmong([...kiro, "src/lib/acp-wire.ts"], patterns)).toEqual(kiro);
  });

  it("leaves the files the guardrail code was moved out of unheld", () => {
    expect(
      guardedAmong(
        [
          "src/lib/pty-server.ts",
          "src/lib/cells/sessions.ts",
          "src/lib/cells/coordinator.ts",
          "src/lib/mac-service/coordinator.ts",
          "src/lib/dial-out/mailbox.ts",
          "src/lib/dial-out/guard.ts",
          "src/lib/design-pages.ts",
          "src/lib/client-reach.ts",
        ],
        patterns,
      ),
    ).toEqual([]);
  });
});
