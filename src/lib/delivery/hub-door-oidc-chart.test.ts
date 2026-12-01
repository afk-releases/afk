import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// The board's sign-in at the door (AFK-4066): only a page is sent to the
// provider, and a sign-in renews with a refresh token for as long as the
// chart allows. Where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

const template = (example: string, ...set: string[]) =>
  execFileSync(
    "helm",
    ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, `examples/${example}/hub/values.yaml`), ...set.flatMap((s) => ["--set", s])],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
const docsOf = (out: string) => parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
const boardPolicy = (docs: any[]) => docs.find((d) => d.kind === "SecurityPolicy" && d.metadata.name === "afk-hub-board");

describe.skipIf(!helm)("the board's sign-in at the door (AFK-4066)", () => {
  it("sends only a page to the provider: a fetch, RSC request or websocket is denied the redirect", () => {
    for (const example of ["azure", "aws"]) {
      const oidc = boardPolicy(docsOf(template(example))).spec.oidc;
      expect([example, oidc.denyRedirect]).toEqual([
        example,
        { headers: [{ name: "sec-fetch-mode", type: "RegularExpression", value: "^(cors|no-cors|same-origin|websocket)$" }] },
      ]);
      const deny = new RegExp(oidc.denyRedirect.headers[0].value);
      expect(["cors", "no-cors", "same-origin", "websocket"].every((m) => deny.test(m))).toBe(true);
      expect(["navigate", "nested-navigate", ""].some((m) => deny.test(m))).toBe(false);
      // Nothing else of the door's sign-in moves: every request still needs a signed-in person.
      expect(oidc.refreshToken).toBe(true);
      expect(oidc.redirectURL).toMatch(/\/oauth2\/callback$/);
    }
  });

  it("asks for offline_access by default, so refreshToken has a refresh token to use", () => {
    const oidc = boardPolicy(docsOf(template("azure"))).spec.oidc;
    expect(oidc.scopes).toEqual(["openid", "profile", "email", "offline_access"]);
  });

  it("keeps a refresh token 7 days by default, and as long as an installation sets", () => {
    expect(boardPolicy(docsOf(template("azure"))).spec.oidc.defaultRefreshTokenTTL).toBe("168h");
    expect(boardPolicy(docsOf(template("azure", "identityProvider.refreshTokenTTL=24h"))).spec.oidc.defaultRefreshTokenTTL).toBe("24h");
  });

  it("renders no SecurityPolicy where afk signs people in itself", () => {
    const docs = docsOf(template("azure", "identityProvider.own=true"));
    expect(docs.filter((d) => d.kind === "SecurityPolicy" && d.metadata.name === "afk-hub-board")).toEqual([]);
  });
});
