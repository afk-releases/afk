import { describe, expect, it } from "vitest";
import { longExplorationEvents } from "./hub-seed-long-exploration";
import { keyShapeRules, makeRules, PATTERNS, redactText, redactValue, type Rules } from "./redaction";

/**
 * The test that passes over a string no pattern can match (AFK-15279): no
 * rule takes out less for it. Each sample is built so a secret scan of the
 * tree doesn't read it as a secret.
 */

const RUN = "Fk3QmZp9wB7xLr2Tn8VcYd4HsJ6Ue1Jq8Ri3Mo5Gn0DxPw7Kb2Lc9Tv4Xz6"; // 59 letters and digits
const HEX = "0123456789abcdef".repeat(2);
const join = (...parts: string[]) => parts.join("");
const basic = Buffer.from("deploy:fixture-word-4f2a").toString("base64");

/** What each rule takes, by its id: a sample for each literal it needs, and what stays of the text around it. */
const SAMPLES: Record<string, { text: string; reads: string }[]> = {
  "private-key": [{ text: join("-----BEGIN RSA PRI", "VATE KEY-----\nMIIfixture\n-----END RSA PRI", "VATE KEY-----"), reads: "[redacted: private key]" }],
  "aws-access-key": ["A3TX", "AKIA", "ASIA", "ABIA", "ACCA"].map((p) => ({ text: join(p, "BOGUSBOGUS234567"), reads: "[redacted: AWS access key …4567]" })),
  "aws-secret-key": ["aws", "AWS", "Aws"].map((p) => ({ text: join(p, "_secret_access_key=", RUN.slice(0, 40)), reads: `${p}_secret_access_key=[redacted: AWS secret key …${RUN.slice(36, 40)}]` })),
  "github-token": ["p", "o", "u", "s", "r"].map((k) => ({ text: join("gh", k, "_", RUN.slice(0, 36)), reads: `[redacted: GitHub token …${RUN.slice(32, 36)}]` })),
  "github-pat": [{ text: join("github", "_pat_", RUN, "abcd"), reads: "[redacted: GitHub token …abcd]" }],
  "gitlab-token": [{ text: join("glpat", "-", RUN.slice(0, 20)), reads: `[redacted: GitLab token …${RUN.slice(16, 20)}]` }],
  "stripe-key": [["sk", "live", "live"], ["sk", "test", "test"], ["rk", "live", "restricted"], ["rk", "test", "restricted"]].map(([k, mode, label]) => ({
    text: join(k, "_", mode, "_", RUN.slice(0, 24)),
    reads: `[redacted: stripe ${label} key …${RUN.slice(20, 24)}]`,
  })),
  "stripe-webhook-secret": [{ text: join("whsec", "_", RUN.slice(0, 24)), reads: `[redacted: stripe webhook secret …${RUN.slice(20, 24)}]` }],
  "slack-token": [{ text: join("xoxb", "-", RUN.slice(0, 20)), reads: `[redacted: Slack token …${RUN.slice(16, 20)}]` }],
  "slack-webhook": [{ text: join("https://hooks.slack", ".com/services/", RUN), reads: `[redacted: Slack webhook …${RUN.slice(-4)}]` }],
  "anthropic-key": [{ text: join("sk-ant", "-api03-", RUN.slice(0, 24)), reads: `[redacted: Anthropic key …${RUN.slice(20, 24)}]` }],
  "openai-key": [{ text: join("sk-", RUN.slice(0, 20), "T3Blbk", "FJ", RUN.slice(20, 40)), reads: `[redacted: OpenAI key …${RUN.slice(36, 40)}]` }],
  "google-api-key": [{ text: join("AI", "za", RUN.slice(0, 35)), reads: `[redacted: Google API key …${RUN.slice(31, 35)}]` }],
  "google-auth-code": [{ text: join("4/", "0", RUN.slice(0, 24)), reads: `[redacted: Google sign-in code …${RUN.slice(20, 24)}]` }],
  "google-oauth-token": [
    { text: join("ya", "29.", RUN.slice(0, 24)), reads: `[redacted: Google access token …${RUN.slice(20, 24)}]` },
    { text: join("1/", "/0", RUN.slice(0, 24)), reads: `[redacted: Google refresh token …${RUN.slice(20, 24)}]` },
  ],
  "npm-token": [{ text: join("npm", "_", RUN.slice(0, 36)), reads: `[redacted: npm token …${RUN.slice(32, 36)}]` }],
  "npmrc-auth": [
    { text: "_authToken = fixture-npmrc-word", reads: "_authToken = [redacted: npm token …word]" },
    { text: "_auth=fixture-npmrc-word", reads: "_auth=[redacted: npm token …word]" },
  ],
  "sendgrid-key": [{ text: join("S", "G.", RUN.slice(0, 22), ".", RUN.slice(0, 43)), reads: `[redacted: SendGrid key …${RUN.slice(39, 43)}]` }],
  "vercel-token": ["i", "p", "a", "k", "r"].map((k) => ({ text: join("vc", k, "_", RUN.slice(0, 24)), reads: `[redacted: Vercel token …${RUN.slice(20, 24)}]` })),
  "kiro-key": [{ text: join("ksk", "_", RUN.slice(0, 24)), reads: `[redacted: Kiro key …${RUN.slice(20, 24)}]` }],
  "identity-center-token": [
    { text: join("ao", "a", RUN.slice(0, 40)), reads: `[redacted: Identity Center access token …${RUN.slice(36, 40)}]` },
    { text: join("ao", "r", RUN.slice(0, 40)), reads: `[redacted: Identity Center refresh token …${RUN.slice(36, 40)}]` },
  ],
  "vault-token": ["s", "b"].map((k) => ({ text: join("hv", k, ".", RUN.slice(0, 24)), reads: `[redacted: OpenBao token …${RUN.slice(20, 24)}]` })),
  "afk-gateway-token": ["1", "2"].map((v) => ({ text: join("afk", "gw", v, ".", RUN.slice(0, 16), ".", HEX), reads: "[redacted: afk gateway token …cdef]" })),
  "afk-step-credential": [{ text: join("afk", "st1.", RUN.slice(0, 43)), reads: `[redacted: afk step credential …${RUN.slice(39, 43)}]` }],
  "azure-storage-key": [{ text: join("Account", "Key=", RUN, RUN.slice(0, 27), "=="), reads: `AccountKey=[redacted: Azure storage key …${RUN.slice(23, 27)}]` }],
  "azure-client-secret": [{ text: join("Fk3", "8Q", "~", RUN.slice(0, 34)), reads: `[redacted: Azure client secret …${RUN.slice(30, 34)}]` }],
  "url-password": ["postgres", "HTTPS"].map((s) => ({ text: `${s}://fixture:p4ssw0rd-fixture@db.example/board`, reads: `${s}://fixture:[redacted: password …ture]@db.example/board` })),
  jwt: [{ text: join("ey", "JhbGciOiJIUzI1NiJ9", ".ey", "JzdWIiOiJmaXh0dXJlIn0", ".", RUN.slice(0, 24)), reads: `[redacted: JWT …${RUN.slice(20, 24)}]` }],
  "basic-auth": ["Authorization", "authorization", "PROXY-AUTHORIZATION"].map((h) => ({ text: `${h}: Basic ${basic}`, reads: `${h}: Basic [redacted: basic auth credential …${basic.slice(-4)}]` })),
  "authorization-bearer": ["Authorization", "authorization", "AUTHORIZATION"].map((h) => ({ text: `${h}: bEaReR fAKE9shrtTok`, reads: `${h}: bEaReR [redacted: bearer token]` })),
  bearer: ["Bearer", "bearer"].map((b) => ({ text: `${b} ${RUN.slice(0, 24)}`, reads: `${b} [redacted: bearer token …${RUN.slice(20, 24)}]` })),
};

const none = makeRules([]);
/** The same rules reading every string, as they did before the skip. */
const everyString = (rules: Rules): Rules => ({ ...rules, might: null });
const around = (text: string) => [text, `before ${text} after`, `{"k":"${text}"}`];

describe("a string no pattern can match is passed over (AFK-15279)", () => {
  it.each(PATTERNS.map((p) => [p.id, p] as const))("%s takes out what it took, alone among the rules and with them", (id, rule) => {
    expect(SAMPLES[id], `a sample for ${id}`).toBeDefined();
    const alone = makeRules([], [rule]);
    for (const { text, reads } of SAMPLES[id]) {
      expect(redactText(text, alone)).toEqual({ text: reads, count: 1 });
      for (const t of around(text)) expect(redactText(t, none)).toEqual(redactText(t, everyString(none)));
      expect(redactText(`before ${text} after`, none).text).not.toContain(text);
    }
  });

  it("has a sample for each literal a rule needs, in the case the rule reads it", () => {
    for (const p of PATTERNS) {
      expect(p.needs?.length, `what ${p.id} needs`).toBeGreaterThan(0);
      const read = (s: string) => (p.re.ignoreCase ? s.toLowerCase() : s);
      for (const need of p.needs!) expect(SAMPLES[p.id].some((s) => read(s.text).includes(read(need))), `a sample of ${p.id} holding ${need}`).toBe(true);
    }
  });

  it("asks of the text the exact matches left: a placeholder's words can be what a pattern needs", () => {
    // Nothing in the text says aws, and the label its first secret reads as does.
    const held = "held-by-afk-0001";
    const rules = makeRules([[held, "aws secret key"]]);
    const text = `${held} = ${RUN.slice(0, 40)}`;
    const read = redactText(text, rules);
    expect(read).toEqual(redactText(text, everyString(rules)));
    expect(read.text).not.toContain(RUN.slice(0, 40));
    // And a pattern's own placeholder, for the pattern after it.
    const two = `${SAMPLES["aws-access-key"][1].text} = ${RUN.slice(0, 40)}`;
    expect(redactText(two, none)).toEqual(redactText(two, everyString(none)));
    expect(redactText(two, none).count).toBe(2);
  });

  it("reads every string where a rule names nothing it needs, as a declared platform's key shapes name nothing", () => {
    const shapes = keyShapeRules("Fixture", [{ prefix: "fx_", chars: "alphanumeric", min: 12, max: 40 }]);
    const rules = makeRules([], [...PATTERNS, ...shapes]);
    expect(rules.might).toBeNull();
    expect(redactText(`the key fx_${RUN.slice(0, 20)} once`, rules).text).toBe(`the key [redacted: Fixture key …${RUN.slice(16, 20)}] once`);
  });

  it("answers the same string the same each time", () => {
    const text = `x ${SAMPLES["kiro-key"][0].text}`;
    expect([1, 2, 3].map(() => redactText(text, none).count)).toEqual([1, 1, 1]);
  });

  it("reads a long exploration's events as reading every string does, a secret in one of them included", () => {
    const events: unknown[] = longExplorationEvents(1_500).map((e) => e.payload);
    events.push({ type: "user_input", text: `mine is ${SAMPLES["stripe-key"][1].text}` });
    const read = redactValue(events, none);
    expect(read.count).toBeGreaterThan(0);
    const whole = redactValue(events, everyString(none));
    expect(read.count).toBe(whole.count);
    expect(JSON.stringify(read.value)).toBe(JSON.stringify(whole.value));
  });
});

describe("a value with a secret in it (AFK-15279)", () => {
  it("keeps its keys, in order, and every part of it that held none", () => {
    const quiet = { a: [1, "two"], b: null };
    const value = { first: quiet, second: { x: "kept", y: SAMPLES["kiro-key"][0].text, z: 3 }, third: "kept too" };
    const { value: read, count } = redactValue(value, none);
    expect(count).toBe(1);
    expect(JSON.stringify(read)).toBe(JSON.stringify({ ...value, second: { x: "kept", y: SAMPLES["kiro-key"][0].reads, z: 3 } }));
    expect(read.first).toBe(quiet);
    expect(value.second.y).toBe(SAMPLES["kiro-key"][0].text);
  });
});
