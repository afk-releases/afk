import { describe, expect, it } from "vitest";
import { countPlaceholders, placeholder } from "./redaction-mark";
import { makeRules, redactJsonl, redactText, redactValue, secretsInFile } from "./redaction";
import { CLICK_OP_PLATFORMS, STAND_IN_PLATFORM } from "./click-op-platforms";

/** An AWS access key's shape, built so a secret scan of the tree doesn't read it as one. */
const FAKE_AWS_KEY = ["AKIA", "BOGUSBOGUS234567"].join("");

const none = makeRules([]);
const red = (text: string) => redactText(text, none).text;

describe("pattern rules", () => {
  it("types each kind of secret, keeping its last four", () => {
    expect(red("key sk_test_51Habcdefghijklmnop4f2a end")).toBe("key [redacted: stripe test key …4f2a] end"); // gitleaks:allow
    expect(red("sk_live_abcdefghijklmnop1234")).toBe("[redacted: stripe live key …1234]"); // gitleaks:allow
    expect(red("AKIAIOSFODNN7EXAMPLE")).toBe("[redacted: AWS access key …MPLE]");
    expect(red(`token ghp_${"a".repeat(32)}9z9z`)).toBe("token [redacted: GitHub token …9z9z]");
    expect(red("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U")).toBe( // gitleaks:allow
      "[redacted: JWT …sR8U]",
    );
  });

  it("takes a Kiro key, bare or behind its bearer (AFK-6738)", () => {
    // Built so a secret scan of the tree doesn't read it as one.
    const key = ["ksk", "_", "Fk3QmZp9wB7xLr2Tn8Vc", "Yd4H"].join("");
    expect(red(`KIRO_API_KEY=${key}`)).toBe("KIRO_API_KEY=[redacted: Kiro key …Yd4H]");
    expect(red(`authorization: Bearer ${key}`)).not.toContain(key);
    expect(red("ksk_placeholder")).toBe("ksk_placeholder");
  });

  it("takes a Kiro sign-in's access token, refresh token and client secret before one is stored (AFK-8027, term 4.4)", () => {
    // Built so a secret scan of the tree doesn't read them as such.
    const access = ["aoa", "AAAAAGczQ7NrXkVp2bLw9cTf4hYs6", "Ue1Jq8Ri3Mo5Gn0Dx:", "MGUCMQDf2kP9sLr4Wq7Ne1Tv5Yh"].join("");
    const refresh = ["aor", "AAAAAGczQ7NrXkVp2bLw9cTf4hYs6", "Ue1Jq8Ri3Mo5Gn0Dx:", "MGUCMQDf2kP9sLr4Wq7Ne1Tv8Zk"].join("");
    const clientSecret = ["eyJraWQiOiJrZXktMTU2NDAyODA5OSIsImFsZyI6IkhTMzg0In0", "eyJzZXJpYWxpemVkIjoiZXhhbXBsZSJ9", "Qm9ndXNTaWduYXR1cmVCb2d1c1NpZw"].join(".");
    expect(red(`authorization: Bearer ${access}`)).not.toContain(access.slice(0, 20));
    expect(red(`{"accessToken":"${access}"}`)).toBe('{"accessToken":"[redacted: Identity Center access token …v5Yh]"}');
    expect(red(`refreshToken=${refresh}`)).toBe("refreshToken=[redacted: Identity Center refresh token …v8Zk]");
    expect(red(`clientSecret ${clientSecret}`)).toBe(`clientSecret [redacted: JWT …${clientSecret.slice(-4)}]`);
    // A word that only starts the same way is left as it is.
    expect(red("aoaAccessTokenShape")).toBe("aoaAccessTokenShape");
  });

  it("takes a short bearer behind its header, and leaves a placeholder for one (AFK-6871)", () => {
    expect(red("\textraHeader = Authorization: Bearer shortFAKE_9x\n")).toBe("\textraHeader = Authorization: Bearer [redacted: bearer token]\n");
    // Built so a secret scan of the tree doesn't read it as one.
    const short = ["abc123", "def456"].join("-");
    expect(red(`curl -H 'Authorization: bearer ${short}' https://example.com`)).toBe("curl -H 'Authorization: bearer [redacted: bearer token]' https://example.com");
    expect(red('{"headers":{"authorization":"Bearer fAKE9shrtTok"}}')).toBe('{"headers":{"authorization":"Bearer [redacted: bearer token]"}}');
    expect(red(JSON.stringify({ out: "Proxy-Authorization: Bearer fAKE9shrtTok" }))).not.toContain("fAKE9shrtTok");
    for (const kept of ["Authorization: Bearer $TOKEN_VALUE", "Authorization: Bearer ${AFK_TOKEN}", "Authorization: Bearer <your-token>", "Authorization: Bearer abc1234", "a Bearer shortFAKE_9x"]) {
      expect(red(kept)).toBe(kept);
    }
    // Built so a secret scan of the tree doesn't read it as one.
    const long = ["Zq9_fake-Lm2Np4", "Rs6Tu8Vw0Yb1Cd3Ef5Gh7Jk9Mn0P"].join("");
    const once = red(`Authorization: Bearer ${long}`);
    expect(once).toBe("Authorization: Bearer [redacted: bearer token …Mn0P]");
    expect(red(once)).toBe(once);
  });

  it("reads 50,000 spaces after an Authorization header's colon in well under 50 ms (AFK-7998)", () => {
    const login = Buffer.from("deploy:hunter2-but-longer").toString("base64");
    for (const [scheme, credential] of [["Basic", login], ["Bearer", "fAKE9shrtTok"]]) {
      for (const pad of [":", ': "', ':\\"']) {
        const text = `authorization${pad}${" ".repeat(50_000)}\nAuthorization: ${scheme} ${credential}`;
        const started = performance.now();
        const out = red(text);
        expect(performance.now() - started).toBeLessThan(50);
        expect(out).not.toContain(credential);
      }
    }
  });

  it("takes a header whose value pretty-printed JSON puts on the next line, past 8 spaces (AFK-7998)", () => {
    const login = Buffer.from("deploy:hunter2-but-longer").toString("base64");
    for (const [scheme, credential] of [["Basic", login], ["Bearer", "fAKE9shrtTok"]]) {
      const pretty = `{\n  "headers": {\n    "Authorization":\n          "${scheme} ${credential}"\n  }\n}`;
      expect(red(pretty)).not.toContain(credential);
      expect(red(`authorization:${" ".repeat(12)}\t${scheme} ${credential}`)).not.toContain(credential);
    }
  });

  it("takes the password out of a connection string and leaves the rest", () => {
    expect(red("postgres://afk:s3cretPassw0rd@db:5432/afk")).toBe("postgres://afk:[redacted: password]@db:5432/afk");
  });

  it("takes a private key block whole, with no tail, even cut off", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"; // gitleaks:allow
    expect(red(`a\n${pem}\nb`)).toBe("a\n[redacted: private key]\nb");
    expect(red("-----BEGIN PRIVATE KEY-----\\nMIIEpAIBAAKCAQEA")).toBe("[redacted: private key]");
  });

  it("takes an .npmrc's token, as TODO-11 saw", () => {
    expect(red("//registry.npmjs.org/:_authToken=abcd1234efgh5678")).toBe("//registry.npmjs.org/:_authToken=[redacted: npm token …5678]"); // gitleaks:allow
  });

  it("leaves prose, and placeholders, alone", () => {
    const prose = "The session ran for 4 minutes and read README.md, then https://example.com/docs.";
    expect(red(prose)).toBe(prose);
    const once = red("sk_test_51Habcdefghijklmnop4f2a"); // gitleaks:allow
    expect(red(once)).toBe(once);
  });
});

describe("afk gateway tokens and Basic credentials (AFK-5717)", () => {
  /** A gateway token's shape, with a made-up signature, built so nothing in the tree reads as one. */
  const session = "0b5e8c1a-1111-4222-8333-944455556666";
  const token = ["afkgw2", session, "c0ffee00-0000-4000-8000-000000000001", "client-fixture", "explore", "acct-1", "1794000000", "1795209600", `3045${"0a1b".repeat(34)}f205`].join(".");
  const basic = Buffer.from(`${session}:${token}`).toString("base64");

  it("takes a gateway token out of curl -v output, in the proxy URL and in the Basic header it sent", () => {
    const curl = [
      `* Uses proxy env variable https_proxy == 'http://${session}:${token}@afk-gateway:3128'`,
      `* Proxy auth using Basic with user '${session}'`,
      "> CONNECT example.com:443 HTTP/1.1",
      "> Host: example.com:443",
      `> Proxy-Authorization: Basic ${basic}`,
      "< HTTP/1.1 403 Forbidden",
    ].join("\n");
    const out = redactText(curl, none);
    expect(out.text).not.toContain(token);
    expect(out.text).not.toContain(basic);
    expect(out.text).toContain(`http://${session}:[redacted: afk gateway token …f205]@afk-gateway:3128`);
    expect(out.text).toContain("> Proxy-Authorization: Basic [redacted: afk gateway token …f205]");
    expect(out.count).toBe(2);
  });

  it("finds the header however it is written: lowercase, -H, JSON, JSON inside JSON", () => {
    expect(red(`proxy-authorization: basic ${basic}`)).toBe("proxy-authorization: basic [redacted: afk gateway token …f205]");
    expect(red(`curl -H "Authorization: Basic ${basic}" x`)).toBe('curl -H "Authorization: Basic [redacted: afk gateway token …f205]" x');
    expect(red(`{"Authorization":"Basic ${basic}"}`)).toBe('{"Authorization":"Basic [redacted: afk gateway token …f205]"}');
    expect(red(`{\\"Authorization\\": \\"Basic ${basic}\\"}`)).toBe('{\\"Authorization\\": \\"Basic [redacted: afk gateway token …f205]\\"}');
  });

  it("takes any other Basic credential as one, and leaves a word after Basic alone", () => {
    const login = Buffer.from("deploy:hunter2-but-longer").toString("base64");
    expect(red(`Authorization: Basic ${login}`)).toBe(`Authorization: Basic ${placeholder("basic auth credential", login)}`);
    expect(red("Authorization: Basic authentication is required")).toBe("Authorization: Basic authentication is required");
  });

  it("takes a bare gateway token, as an env or a header prints it", () => {
    expect(red(`x-api-key: ${token}`)).toBe("x-api-key: [redacted: afk gateway token …f205]");
  });

  it("takes a gateway token written after a percent-encoded byte, as a telemetry header writes it (AFK-9745)", () => {
    expect(red(`OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20${token}`)).toBe(
      "OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20[redacted: afk gateway token …f205]",
    );
    expect(red(`user%3A${token}`)).toBe("user%3A[redacted: afk gateway token …f205]");
    expect(red(`key%3d${token}&x=1`)).toBe("key%3d[redacted: afk gateway token …f205]&x=1");
    expect(red(`notafkgw2.${token.slice(7)}`)).toBe(`notafkgw2.${token.slice(7)}`);
  });
});

describe("a fenced build's step credential (AFK-10183)", () => {
  /** Its shape, `afkst1.` and 43 base64url characters, ending in one a word boundary doesn't follow. */
  const credential = `afkst1.${"Qx9-".repeat(10)}z_-`;

  it("is taken out bare, as a RUN step that prints its env shows it, and in the proxy URL beside it", () => {
    expect(red(`AFK_STEP=${credential} next`)).toBe("AFK_STEP=[redacted: afk step credential …Qx9z] next");
    expect(red(`HTTPS_PROXY=http://run-1:${credential}@afk-cell-agent.ns.svc:8085`)).not.toContain(credential);
    expect(red(`notafkst1.${credential.slice(7)}`)).toBe(`notafkst1.${credential.slice(7)}`);
    expect(red(`afkst1.${"a".repeat(42)}`)).toBe(`afkst1.${"a".repeat(42)}`);
  });
});

describe("prefixed keys after a percent-encoded byte (AFK-9843)", () => {
  // Each built so a secret scan of the tree doesn't read it as one.
  const keys: [string, string, string][] = [
    ["github-token", "GitHub token", ["ghp", "_", "Fk3QmZp9wB7xLr2Tn8VcYd4HsJ6Ue1Jq8Ri3"].join("")],
    ["github-pat", "GitHub token", ["github", "_pat_", "11ABCDEFG0Fk3QmZp9wB7x_Lr2Tn8VcYd4HsJ6Ue1Jq8Ri3Mo5Gn0DxPw7Kb2Lc9"].join("")],
    ["gitlab-token", "GitLab token", ["glpat", "-", "Fk3QmZp9wB7xLr2Tn8Vc"].join("")],
    ["stripe-key", "stripe live key", ["sk", "_live_", "Fk3QmZp9wB7xLr2Tn8Vc"].join("")],
    ["stripe-webhook-secret", "stripe webhook secret", ["whsec", "_", "Fk3QmZp9wB7xLr2Tn8VcYd4H"].join("")],
    ["slack-token", "Slack token", ["xoxb", "-", "1234567890-Fk3QmZp9wB7x"].join("")],
    ["anthropic-key", "Anthropic key", ["sk-ant", "-oat01-", "Fk3QmZp9wB7x", "Lr2Tn8VcYd4H"].join("")],
    ["openai-key", "OpenAI key", ["sk-proj", "-Fk3QmZp9wB7xLr2Tn8Vc", "T3Blbk", "FJ", "Yd4HsJ6Ue1Jq8Ri3Mo5G"].join("")],
    ["npm-token", "npm token", ["npm", "_", "Fk3QmZp9wB7xLr2Tn8VcYd4HsJ6Ue1Jq8Ri3"].join("")],
    ["vercel-token", "Vercel token", ["vcp", "_", "Fk3QmZp9wB7xLr2Tn8VcYd4H"].join("")],
    ["kiro-key", "Kiro key", ["ksk", "_", "Fk3QmZp9wB7xLr2Tn8VcYd4H"].join("")],
    ["azure-client-secret", "Azure client secret", ["Fk3", "8Q~", "mZp9wB7xLr2Tn8VcYd4HsJ6Ue1Jq8Ri3Mo"].join("")],
    ["vault-token", "OpenBao token", ["hvs", ".", "Fk3QmZp9wB7xLr2Tn8VcYd4H"].join("")],
    ["jwt", "JWT", ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJmaXh0dXJlIn0", "Qm9ndXNTaWduYXR1cmVCb2d1cw"].join(".")],
  ];

  it.each(keys)("takes a %s written after %XX, as a URL or a query string carries it", (_id, label, key) => {
    const hidden = placeholder(label, key);
    expect(red(`authorization=Bearer%20${key}`)).toBe(`authorization=Bearer%20${hidden}`);
    expect(red(`?key=%22${key}%22&x=1`)).toBe(`?key=%22${hidden}%22&x=1`);
    expect(red(`key%3d${key}`)).toBe(`key%3d${hidden}`);
    // A word character before the prefix that no %XX accounts for still keeps it a word.
    expect(red(`x${key}`)).toBe(`x${key}`);
  });

  it("leaves ordinary percent-encoded text as it is", () => {
    const prose = [
      "Ask the team whether ghp_ tokens, sk-ant- keys, npm_ installs, hvs.policies and xoxb- bots belong in the guide;",
      "eyJ starts base64 of a brace, glpat- and whsec_ are only prefixes, and vcp_ or ksk_ alone is nothing at all.",
      "A sentence with 100% of its words encoded, AKIA and AIza included, gains no redactions: sk_live_ or rk_test_.",
    ].join(" ");
    for (const encoded of [encodeURIComponent(prose), encodeURI(prose), prose.split("").map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("")]) {
      expect(redactText(encoded, none).count).toBe(0);
      expect(red(encoded)).toBe(encoded);
    }
  });
});

describe("a key each click op platform shows once (AFK-10225)", () => {
  // Each built so a secret scan of the tree doesn't read it as one.
  const pem = ["-----BEGIN RSA ", "PRIVATE KEY-----\nMIIEowIBAAKCAQEAfixturefixturefixture\nQm9ndXNLZXlCb2d1c0tleQ==\n-----END RSA ", "PRIVATE KEY-----"].join("");
  const shown: Record<string, [label: string, key: string][]> = {
    GitHub: [
      ["private key", pem],
      ["GitHub token", ["github", "_pat_", "11ABCDEFG0Fk3QmZp9wB7x_Lr2Tn8VcYd4HsJ6Ue1Jq8Ri3Mo5Gn0DxPw7Kb2Lc9"].join("")],
      ["GitHub token", ["ghp", "_", "Fk3QmZp9wB7xLr2Tn8VcYd4HsJ6Ue1Jq8Ri3"].join("")],
    ],
    Vercel: [["Vercel token", ["vcp", "_", "Fk3QmZp9wB7xLr2Tn8VcYd4H"].join("")]],
    AWS: [
      ["AWS access key", ["AKIA", "QYLPMN5HFIQR7XYZ"].join("")],
      ["AWS secret key", ["Fk3QmZp9wB7xLr2Tn8VcYd4H", "sJ6Ue1Jq8Ri3Mo5G"].join("")],
    ],
    Azure: [["Azure client secret", ["Fk3", "8Q~", "mZp9wB7xLr2Tn8VcYd4HsJ6Ue1Jq8Ri3Mo"].join("")]],
    // The stand-in a copy serves shows a private key, as GitHub's App page does.
    "Stand-in": [["private key", pem]],
  };

  it("names a key shape for every platform a click op reaches", () => {
    expect(Object.keys(shown).sort()).toEqual([...CLICK_OP_PLATFORMS.map((p) => p.name), STAND_IN_PLATFORM].sort());
  });

  it.each(Object.entries(shown).flatMap(([platform, keys]) => keys.map(([label, key]) => [platform, label, key] as const)))("takes %s's %s out of a page's snapshot", (_platform, label, key) => {
    const line = label === "AWS secret key" ? `- textbox "AWS secret access key" [ref=e4]: ${key}` : `- textbox "Your key" [ref=e4]: ${key}`;
    const out = red(line);
    expect(out).not.toContain(key);
    expect(out).toContain(`[redacted: ${label}`);
  });
});

describe("Google's sign-in code and tokens (AFK-11666, AFK-11904)", () => {
  // Each built so a secret scan of the tree doesn't read it as one.
  const code = ["4/0", "AbXyFk3QmZp9wB7xLr2Tn8VcYd4HsJ6Ue1Jq8Ri3Mo5Gn0DxPw7Kb2Lc9"].join("");
  const access = ["ya29", ".a0AfH6SMBFk3QmZp9wB7xLr2Tn8VcYd4HsJ6"].join("");
  const refresh = ["1//0", "gFk3QmZp9wB7xLr2Tn8VcYd4HsJ6Ue1"].join("");

  it("takes out the code Google's page hands back, wherever it is pasted or printed", () => {
    for (const line of [`code=${code}`, `{"code":"${code}"}`, `Enter the code: ${code}`, `?code=%22${code}`]) {
      const out = red(line);
      expect(out, line).not.toContain(code);
      expect(out).toContain("[redacted: Google sign-in code");
    }
  });

  it("takes out Google's access and refresh tokens", () => {
    expect(red(`Bearer-less ${access} here`)).toContain("[redacted: Google access token");
    expect(red(`"refresh_token": "${refresh}"`)).toContain("[redacted: Google refresh token");
  });

  it("leaves a path, a fraction and a short 4/0 as they are", () => {
    for (const text of ["src/lib/4/0", "4/0 of the runs", "a ratio of 14/0Abcdefghijklmnopqrstuvwxyz", "page 4/0A"]) expect(red(text), text).toBe(text);
  });
});

describe("exact rules", () => {
  it("matches an issued secret, raw and JSON-escaped, and labels it", () => {
    const rules = makeRules([["tok\"en-1234567890", "credential API_KEY"]]);
    expect(redactText('say tok"en-1234567890', rules).text).toBe("say [redacted: credential API_KEY …7890]");
    expect(redactText(JSON.stringify({ a: 'tok"en-1234567890' }), rules).text).toBe('{"a":"[redacted: credential API_KEY …7890]"}');
  });

  it("matches a secret as a regular expression's source writes it, raw and JSON-escaped (AFK-7430)", () => {
    const fake = "FAKEfixture+not/a.real+secret/0123456789";
    const asSource = "FAKEfixture\\+not/a\\.real\\+secret/0123456789";
    const rules = makeRules([[fake, "credential FIXTURE"]]);
    // As the logger meets it, before it writes a line as JSON: V8's `RegExp: ` frame name.
    expect(redactText(`top 172ms RegExp: ${asSource}|other`, rules).text).toBe("top 172ms RegExp: [redacted: credential FIXTURE …6789]|other");
    // As read_hub_log meets it, a raw JSON line with every backslash doubled.
    const line = JSON.stringify({ msg: `RegExp: ${asSource}|other` });
    expect(line).toContain("\\\\+");
    expect(redactText(line, rules).text).toBe('{"msg":"RegExp: [redacted: credential FIXTURE …6789]|other"}');
    expect(redactText(`say ${fake}`, rules).text).toBe("say [redacted: credential FIXTURE …6789]");
  });

  it("ignores values too short to be secrets", () => {
    expect(makeRules([["short", "x"]]).matcher).toBeNull();
  });

  it("can leave patterns off", () => {
    const rules = makeRules([["abcdefgh12345678", "token"]]);
    const r = redactText("abcdefgh12345678 sk_test_51Habcdefghijklmnop4f2a", rules, { patterns: false }); // gitleaks:allow
    expect(r.text).toBe("[redacted: token …5678] sk_test_51Habcdefghijklmnop4f2a"); // gitleaks:allow
    expect(r.count).toBe(1);
  });
});

describe("the rules' version", () => {
  it("moves when a secret is added, and not otherwise", () => {
    expect(makeRules([]).version).toBe(makeRules([]).version);
    expect(makeRules([["abcdefgh12345678", "a"]]).version).not.toBe(makeRules([]).version);
    expect(makeRules([["abcdefgh12345678", "a"]]).version).toBe(makeRules([["abcdefgh12345678", "b"]]).version);
  });

  it("moves when a pattern is added", () => {
    const extra = { id: "x", re: /xyz_[0-9]{8}/g, label: "x" };
    expect(makeRules([], [extra]).version).not.toBe(makeRules([]).version);
  });

  it("never carries a secret", () => {
    expect(makeRules([["abcdefgh12345678", "a"]]).version).not.toContain("abcdefgh");
  });
});

describe("redactValue", () => {
  it("returns the same value when nothing changed, and a new one when something did", () => {
    const value = { a: ["plain", { b: "text" }] };
    expect(redactValue(value, none).value).toBe(value);
    const secret = { a: ["plain", { b: "AKIAIOSFODNN7EXAMPLE" }], c: "same" };
    const out = redactValue(secret, none);
    expect(out.count).toBe(1);
    expect(out.value).toEqual({ a: ["plain", { b: "[redacted: AWS access key …MPLE]" }], c: "same" });
    expect(secret.a[1]).toEqual({ b: "AKIAIOSFODNN7EXAMPLE" });
    expect(countPlaceholders(out.value)).toBe(1);
  });
});

describe("secretsInFile", () => {
  it("takes a one-value file whole and a key file's long runs, not its hosts or paths", () => {
    expect(secretsInFile("abcd1234efgh5678\n")).toEqual(["abcd1234efgh5678"]);
    const kube = [
      "server: https://dns-1234abcd.hcp.uksouth.azmk8s.io:443",
      "certificate: /Users/x/.kube/ca-1234567890abcdef.crt",
      "token: eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMyJ9abcdef", // gitleaks:allow
    ].join("\n");
    expect(secretsInFile(kube)).toEqual(["eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMyJ9abcdef"]);
  });
});

describe("placeholder", () => {
  it("drops the tail where the secret is too short to spare it", () => {
    expect(placeholder("x", "abc")).toBe("[redacted: x]");
  });
});

describe("redactJsonl (AFK-1064)", () => {
  const issued = "afk-issued-0123456789abcdef";
  const rules = makeRules([[issued, "afk session token"]]);
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"; // gitleaks:allow
  const lines = [
    { type: "user", uuid: "u-1", parentUuid: null, sessionId: "s-1", message: { role: "user", content: "print the key" } },
    {
      type: "user",
      uuid: "u-2",
      parentUuid: "a-1",
      sessionId: "s-1",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01", content: [{ type: "text", text: `${pem}\n${FAKE_AWS_KEY} and ${issued}` }] }] },
    },
    {
      type: "assistant",
      uuid: "a-2",
      parentUuid: "u-2",
      sessionId: "s-1",
      message: { id: "msg_01", role: "assistant", content: [{ type: "thinking", thinking: "it read sk_test_51Habcdefghijklmnop4f2a", signature: "c2lnbmF0dXJl" }, { type: "redacted_thinking", data: "sk_test_51Habcdefghijklmnop4f2a" }, { type: "text", text: "Done." }] }, // gitleaks:allow
    },
    { type: "assistant", uuid: "a-3", parentUuid: "a-2", sessionId: "s-1", message: { content: [{ type: "thinking", thinking: "nothing secret here", signature: "c2ln" }] } },
  ];
  const text = `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
  const out = redactJsonl(text, rules);
  const parsed = out.text.trimEnd().split("\n").map((l) => JSON.parse(l));

  it("takes out an escaped key block, a pattern and an issued secret inside a nested tool result", () => {
    expect(out.text).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(out.text).not.toContain(FAKE_AWS_KEY);
    expect(out.text).not.toContain(issued);
    const result = parsed[1].message.content[0].content[0].text;
    expect(result).toBe("[redacted: private key]\n[redacted: AWS access key …4567] and [redacted: afk session token …cdef]");
    expect(out.count).toBe(4);
  });

  it("keeps every line JSON, its ids and chain, and a line nothing matched byte for byte", () => {
    expect(out.text.endsWith("\n")).toBe(true);
    expect(parsed.map((l) => [l.uuid, l.parentUuid, l.sessionId])).toEqual(lines.map((l) => [l.uuid, l.parentUuid, l.sessionId]));
    expect(parsed[1].message.content[0].tool_use_id).toBe("toolu_01");
    expect(parsed[2].message.id).toBe("msg_01");
    const kept = out.text.split("\n");
    expect(kept[0]).toBe(JSON.stringify(lines[0]));
    expect(kept[3]).toBe(JSON.stringify(lines[3]));
  });

  it("turns a thinking block that held a secret into text, and leaves sealed thinking alone", () => {
    expect(parsed[2].message.content[0]).toEqual({ type: "text", text: "it read [redacted: stripe test key …4f2a]" });
    expect(parsed[2].message.content[1]).toEqual(lines[2].message.content[1]);
    expect(parsed[3].message.content[0].signature).toBe("c2ln");
  });

  it("redacts a line that is not JSON as text", () => {
    expect(redactJsonl(`{"uuid":"x"}\n{"cut": "${FAKE_AWS_KEY}`, rules).text).toBe(`{"uuid":"x"}\n{"cut": "[redacted: AWS access key …4567]`);
  });
});

describe("encoded bytes stay whole (AFK-12822)", () => {
  const issued = "afk-issued-0123456789abcdef";
  const rules = makeRules([[issued, "afk session token"]]);
  // Base64 a screenshot's could hold, each meeting a pattern by chance: an Identity Center token's `/aoa…`, and a Google sign-in code's `+4/0…`.
  const identity = `iVBORw0KGgoAAAANSUhEUgAA/aoa${"Qk1Y".repeat(8)}AAAAAElFTkSuQmCC`;
  const google = `iVBORw0KGgoAAAANSUhEUgAA+4/0${"abcd".repeat(5)}AAAAAElFTkSuQmCC`;
  const picture = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  const line = (data: string) => ({
    type: "user",
    uuid: "u-1",
    parentUuid: "a-1",
    sessionId: "s-1",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_01", content: [picture(data), { type: "text", text: `shot taken, ${FAKE_AWS_KEY} in the log` }] },
        { type: "document", source: { type: "base64", media_type: "application/pdf", data } },
        { type: "text", text: `and ${issued}` },
      ],
    },
  });

  it("meets a pattern in each picture's data, as main's walk did", () => {
    for (const data of [identity, google]) expect(redactText(data, none).count).toBe(1);
  });

  for (const [name, data] of [["/aoa", identity], ["+4/0", google]] as const) {
    it(`leaves a tool result's picture and a document whole where their data holds ${name}, and takes out the secrets beside them`, () => {
      const out = redactJsonl(`${JSON.stringify(line(data))}\n`, rules);
      const parsed = JSON.parse(out.text.trimEnd());
      const [result, doc, text] = parsed.message.content;
      expect(result.content[0].source.data).toBe(data);
      expect(doc.source.data).toBe(data);
      expect(result.content[1].text).toBe("shot taken, [redacted: AWS access key …4567] in the log");
      expect(text.text).toBe("and [redacted: afk session token …cdef]");
      expect(out.count).toBe(2);
    });

    it(`leaves the same picture whole in an event or a read of history where its data holds ${name} (redactValue)`, () => {
      const event = { type: "user", message: line(data).message };
      const { value, count } = redactValue(event as unknown, rules);
      const [result, doc] = (value as typeof event & { message: { content: [{ content: [{ source: { data: string } }, { text: string }] }, { source: { data: string } }] } }).message.content;
      expect(result.content[0].source.data).toBe(data);
      expect(doc.source.data).toBe(data);
      expect(result.content[1].text).toBe("shot taken, [redacted: AWS access key …4567] in the log");
      expect(count).toBe(2);
    });
  }

  it("redacts a string named data where it is not a base64 source", () => {
    const { value } = redactValue({ type: "text", data: `key ${FAKE_AWS_KEY}` }, rules);
    expect(value.data).toBe("key [redacted: AWS access key …4567]");
  });

  it("redacts a base64 source's data or a blob that is not base64 throughout", () => {
    const { value } = redactValue(
      { source: { type: "base64", media_type: "image/png", data: `key ${FAKE_AWS_KEY}` }, resource: { mimeType: "application/pdf", blob: `key ${FAKE_AWS_KEY}` } },
      rules,
    );
    expect(value.source.data).toBe("key [redacted: AWS access key …4567]");
    expect(value.resource.blob).toBe("key [redacted: AWS access key …4567]");
  });

  it("leaves a packed Kiro store's pictures and binary files whole, and redacts its text", () => {
    const messages = [
      JSON.stringify({ role: "user", content: [{ type: "image", mimeType: "image/png", data: identity }, { type: "text", text: `see ${FAKE_AWS_KEY}` }] }),
      JSON.stringify({ role: "user", content: [{ type: "resource", resource: { uri: "file:///a.pdf", mimeType: "application/pdf", blob: google } }] }),
    ].join("\n");
    const packed = [
      { kiro_file: "abc/sess_1/messages.jsonl", text: `${messages}\n` },
      { kiro_file: "abc/sess_1/blob.bin", base64: google },
      { kiro_file: "abc/sess_1/notes.txt", text: `kept ${FAKE_AWS_KEY}` },
    ];
    const out = redactJsonl(packed.map((l) => JSON.stringify(l)).join("\n"), rules);
    const [store, bin, notes] = out.text.split("\n").map((l) => JSON.parse(l));
    const [first, second] = store.text.trimEnd().split("\n").map((l: string) => JSON.parse(l));
    expect(first.content[0].data).toBe(identity);
    expect(first.content[1].text).toBe("see [redacted: AWS access key …4567]");
    expect(second.content[0].resource.blob).toBe(google);
    expect(bin.base64).toBe(google);
    expect(notes.text).toBe("kept [redacted: AWS access key …4567]");
  });
});
