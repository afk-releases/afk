import { describe, expect, it } from "vitest";
import { GET, PUT } from "@/app/api/runner/[id]/transcript/route";
import { createProduct } from "../store/bound/products";
import { createSession, setSessionRunner } from "../store/bound/sessions";
import { hashToken, linkFor, setAdopter } from "../runner-link";
import { PROTOCOL_HEADER, RUNNER_PROTOCOL } from "../runner-protocol";
import { readTranscript, saveTranscript, TRANSCRIPT_MAX_BYTES, TRANSCRIPT_PUT_HOLDS, transcriptCapFor } from "./transcripts";
import { PROXY_BODY_MAX } from "../capped-body";

/**
 * A pod's transcript on the hub (AFK-1064): redacted as it is kept, so a
 * secret a runner older than this sent in clear is never stored, and again
 * as it is got, so one stored before this is never served.
 */

const CLI = "0b7f3a52-4c1e-4f7e-9d2a-5e8f0c1d2e3f";
/** An AWS access key's shape, built so a secret scan of the tree doesn't read it as one. */
const PRINTED = ["AKIA", "BOGUSBOGUS234567"].join("");
const line = (uuid: string, text: string) =>
  JSON.stringify({ type: "user", uuid, parentUuid: null, message: { content: [{ type: "tool_result", tool_use_id: "toolu_01", content: text }] } });

async function linked(): Promise<string> {
  const product = await createProduct(`Transcripts ${Math.random()}`);
  const row = await createSession("product", product.id, "a pod session");
  await setSessionRunner(row.id, hashToken("tok"));
  setAdopter(async () => true);
  await linkFor(row.id, "tok", { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 0, busy: false });
  return row.id;
}

const req = (id: string, method: string, body?: string, cli = CLI) =>
  new Request(`http://hub/api/runner/${id}/transcript?cli=${cli}`, {
    method,
    headers: { authorization: "Bearer tok", [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL) },
    body,
  });

describe("the hub's copy of a pod's transcript (AFK-1064)", () => {
  it("keeps a secret sent in clear as its placeholder, every line still JSON", async () => {
    const id = await linked();
    const body = `${line("u-1", "hello")}\n${line("u-2", `key ${PRINTED}`)}\n`;
    const put = await PUT(req(id, "PUT", body), { params: Promise.resolve({ id }) });
    expect(put.status).toBe(200);
    const kept = (await readTranscript(id, CLI))!.toString("utf8");
    expect(kept).not.toContain(PRINTED);
    expect(kept.split("\n")[0]).toBe(line("u-1", "hello"));
    expect(JSON.parse(kept.split("\n")[1]).message.content[0].content).toBe("key [redacted: AWS access key …4567]");
  });

  it("serves one stored in clear before this landed redacted", async () => {
    const id = await linked();
    await saveTranscript(id, CLI, Buffer.from(`${line("u-1", PRINTED)}\n`));
    const got = await GET(req(id, "GET"), { params: Promise.resolve({ id }) });
    expect(got.status).toBe(200);
    const text = await got.text();
    expect(text).not.toContain(PRINTED);
    expect(JSON.parse(text.trim()).uuid).toBe("u-1");
  });

  it("keeps a Kiro session's store under its sess_ id, redacted, and takes no other name (AFK-6741)", async () => {
    const id = await linked();
    const kiro = `sess_${CLI}`;
    const body = `${JSON.stringify({ kiro_file: `abc/${kiro}/messages.jsonl`, text: `key ${PRINTED}` })}\n`;
    expect((await PUT(req(id, "PUT", body, kiro), { params: Promise.resolve({ id }) })).status).toBe(200);
    const got = await GET(req(id, "GET", undefined, kiro), { params: Promise.resolve({ id }) });
    expect(got.status).toBe(200);
    const entry = JSON.parse((await got.text()).trim());
    expect(entry.kiro_file).toBe(`abc/${kiro}/messages.jsonl`);
    expect(entry.text).not.toContain(PRINTED);
    expect((await PUT(req(id, "PUT", body, `sess_../${CLI}`), { params: Promise.resolve({ id }) })).status).toBe(400);
  });
});

describe("the most of a transcript the hub keeps (AFK-8988)", () => {
  it("is what a quarter of the hub's memory holds at a PUT's nine copies, never past what Next hands a route whole", () => {
    expect(TRANSCRIPT_PUT_HOLDS).toBe(9);
    expect(transcriptCapFor(2 * 1024 ** 3)).toBe(Math.floor((2 * 1024 ** 3) / 36));
    expect(transcriptCapFor(8 * 1024 ** 3)).toBe(Math.floor((8 * 1024 ** 3) / 36));
    expect(transcriptCapFor(64 * 1024 ** 3)).toBe(PROXY_BODY_MAX);
    expect(transcriptCapFor(null)).toBe(PROXY_BODY_MAX);
    expect(TRANSCRIPT_MAX_BYTES).toBeLessThanOrEqual(PROXY_BODY_MAX);
  });

  it("refuses one past it 413, naming the cap a runner reads to put it again from its last compaction", async () => {
    const id = await linked();
    const r = new Request(`http://hub/api/runner/${id}/transcript?cli=${CLI}`, {
      method: "PUT",
      headers: { authorization: "Bearer tok", [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL), "content-length": String(TRANSCRIPT_MAX_BYTES + 1) },
      body: "{}",
    });
    const put = await PUT(r, { params: Promise.resolve({ id }) });
    expect(put.status).toBe(413);
    expect(await put.json()).toEqual({ error: `a transcript here is at most ${TRANSCRIPT_MAX_BYTES} bytes`, most: TRANSCRIPT_MAX_BYTES });
    expect(await readTranscript(id, CLI)).toBeNull();
  });
});
