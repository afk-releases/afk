import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHECK_PODS_RECORD, CHECK_RECORD_BYTES, CheckAnswers, CheckRecord, TOO_LARGE_TO_KEEP, answerRecordName } from "./agent.mts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";

// The record a cell agent keeps of its checks for the agent after it
// (AFK-7730), written and read through the agent's own client against a
// real kube-apiserver (Verification standard 5.3): the fake in
// check-record.test.ts stores any body at any size, and the API server
// takes at most 1 MiB of a Secret's data.

const NAMESPACE = "afk-cell-fixture";
const KEY = "fixture-personal-checks/afk-check-0a1b2c3d";

let api: KubeApi;
beforeAll(async () => {
  api = await startKubeApi();
  await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: NAMESPACE } });
}, 120_000);
afterAll(async () => {
  await api?.stop();
});

/** An answer whose check said `bytes` of incompressible output. */
const answer = (bytes: number) => ({ setup: null, check: { code: 0, output: randomBytes(Math.ceil((bytes * 3) / 4)).toString("base64").slice(0, bytes), reason: null }, error: null });

describe("a cell agent's record of its checks on a real API server", () => {
  it("is read back by the next life's record, an answer near its room among it", async () => {
    const answers = new CheckAnswers();
    const record = new CheckRecord(api.kube, NAMESPACE, "fixture", answers);
    record.start();
    answers.ran(KEY);
    // Just under the record's room once gzipped, which the server takes.
    answers.keep(KEY, "f".repeat(40), answer(CHECK_RECORD_BYTES - 4096), "t".repeat(32));
    await record.flush();
    expect(await api.kube.get(`/api/v1/namespaces/${NAMESPACE}/secrets/${answerRecordName(KEY)}`)).not.toBeNull();

    const next = new CheckAnswers();
    await new CheckRecord(api.kube, NAMESPACE, "fixture", next).load();
    expect(next.hasRun(KEY)).toBe(true);
    expect(next.get(KEY)?.result.check?.output).toBe(answers.get(KEY)?.result.check?.output);
  });

  it("records an answer past 1 MiB as lost with why, where the server would refuse it as a Secret", async () => {
    const big = answer(1536 * 1024);
    // The server's own refusal of such a Secret, which the record never meets.
    await expect(
      api.kube.apply(`/api/v1/namespaces/${NAMESPACE}/secrets/too-large`, { apiVersion: "v1", kind: "Secret", metadata: { name: "too-large", namespace: NAMESPACE }, type: "Opaque", data: { record: Buffer.from(JSON.stringify(big)).toString("base64") } }),
    ).rejects.toThrow(/too long|too large|exceeds|1048576/i);

    const answers = new CheckAnswers();
    const record = new CheckRecord(api.kube, NAMESPACE, "fixture", answers);
    record.start();
    const key = "fixture-personal-checks/afk-check-99999999";
    answers.ran(key);
    answers.keep(key, "f".repeat(40), big, "t".repeat(32));
    await record.flush();
    expect(await api.kube.get(`/api/v1/namespaces/${NAMESPACE}/secrets/${answerRecordName(key)}`)).toBeNull();
    expect(await api.kube.get(`/api/v1/namespaces/${NAMESPACE}/secrets/${CHECK_PODS_RECORD}`)).not.toBeNull();

    const next = new CheckAnswers();
    await new CheckRecord(api.kube, NAMESPACE, "fixture", next).load();
    expect(next.get(key)).toBeNull();
    expect(next.lostWhy(key)).toBe(TOO_LARGE_TO_KEEP);
  });
});
