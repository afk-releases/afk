import { describe, expect, it } from "vitest";
import { scrubValues, secretManager, secretManifest, secretPut } from "./agent.mts";

// Values into a Secret of a Do's own copy (AFK-7610): what the agent takes
// from the hub, the manifest it applies, and what it says of kubectl's
// words, which never hold a value.

const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("a Secret write, as the agent takes it (AFK-7610)", () => {
  it("takes a Secret's name, keys with base64 values and workloads to restart", () => {
    const put = secretPut({ env: "do-copy-151eb7e-942f", secret: "shop-stripe", values: [{ key: "secretKey", data: b64("sk_test_fixture") }], restart: ["deployment/shop-back-office"] });
    expect(put.secret).toBe("shop-stripe");
    expect(put.values.map((v) => [v.key, v.bytes.toString()])).toEqual([["secretKey", "sk_test_fixture"]]);
    expect(put.restart).toEqual(["deployment/shop-back-office"]);
  });

  it("refuses another environment, a bad or afk's own Secret, a bad key, value or workload, and a key given twice", () => {
    const ok = { env: "do-copy-151eb7e-942f", secret: "shop-stripe", values: [{ key: "secretKey", data: b64("v") }], restart: [] as string[] };
    expect(() => secretPut({ ...ok, env: "integration" })).toThrow(/integration is not a Do's own environment/);
    expect(() => secretPut({ ...ok, env: "../do-x" })).toThrow(/is not an environment/);
    expect(() => secretPut({ ...ok, secret: "../x" })).toThrow(/not a Secret's name/);
    for (const own of ["zot-pull", "openbao-jwt", "vc-vcluster", "afk-egress", "sh.helm.release.v1.shop.v3"]) expect(() => secretPut({ ...ok, secret: own }), own).toThrow(/one afk writes itself/);
    expect(() => secretPut({ ...ok, values: [] })).toThrow(/no values/);
    expect(() => secretPut({ ...ok, values: [{ key: "a b", data: b64("v") }] })).toThrow(/not a key/);
    expect(() => secretPut({ ...ok, values: [{ key: "k", data: "not base64!" }] })).toThrow(/not base64/);
    expect(() => secretPut({ ...ok, values: [{ key: "k", data: "" }] })).toThrow(/is 0 bytes/);
    expect(() => secretPut({ ...ok, values: [{ key: "k", data: b64("v") }, { key: "k", data: b64("w") }] })).toThrow(/given twice/);
    expect(() => secretPut({ ...ok, restart: ["pod/shop-0"] })).toThrow(/not a workload to restart/);
  });

  it("applies the Secret with these keys alone, so no other key changes", () => {
    const put = secretPut({ env: "do-copy-151eb7e-942f", secret: "shop-stripe", values: [{ key: "secretKey", data: b64("sk") }, { key: "webhookSecret", data: b64("wh") }], restart: [] });
    expect(secretManifest("p-shop-do-copy", put.secret, put.values)).toEqual({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: "shop-stripe", namespace: "p-shop-do-copy" },
      data: { secretKey: b64("sk"), webhookSecret: b64("wh") },
    });
  });

  it("writes each key as a manager of its own, so a write of one key never drops another", () => {
    expect(secretManager("secretKey")).toMatch(/^afk-put-in-copy-[0-9a-f]{16}$/);
    expect(secretManager("secretKey")).toBe(secretManager("secretKey"));
    expect(secretManager("secretKey")).not.toBe(secretManager("webhookSecret"));
  });

  it("takes every value out of what kubectl said, as it is and in base64", () => {
    const values = [{ bytes: Buffer.from("sk_test_fixture\n") }, { bytes: Buffer.from("whsec_fixture") }];
    expect(scrubValues(`error: data.secretKey: ${b64("sk_test_fixture\n")} and sk_test_fixture and whsec_fixture`, values)).toBe("error: data.secretKey: [a value] and [a value] and [a value]");
  });
});
