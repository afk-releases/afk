import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { bundleOf } from "../../../mac-agent/agent.mts";
import type { MacJob } from "../mac-service/types";
import { createMacJob, getMacJob } from "../store/bound/macs";
import { keepTiming, receiveComposed } from "./mac";

/**
 * A journey's recording from its Mac (AFK-3651): the job composed it where
 * it ran, and only the clip and what the run came to come back, as the
 * agent's `bundleOf` writes a recording's bundle. afk keeps it within its
 * cap, unpacks plain files alone into the run's own directory and reads the
 * result as untrusted. Real bundles, written by the agent's own code.
 */

const root = mkdtempSync(path.join(tmpdir(), "afk-record-composed-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const job = { id: "job-1", result: { composed: true } } as unknown as MacJob;

async function bundled(fill: (dir: string) => void): Promise<Buffer> {
  const dir = mkdtempSync(path.join(root, "src-"));
  fill(dir);
  const parts: Buffer[] = [];
  for await (const b of bundleOf(dir)) parts.push(b);
  return Buffer.concat(parts);
}
const sending = (bytes: Buffer) => async () => ({ name: "r", contentType: "application/octet-stream", body: Readable.toWeb(Readable.from([bytes])) as ReadableStream<Uint8Array> });
const recorded = { kind: "recorded", durationMs: 9000, steps: [{ title: "Open the till", offsetMs: 500 }], taps: 2 };

describe("a recording composed in its Mac job, received (AFK-3651)", () => {
  it("keeps the clip and reads what it came to, as the agent bundled them", async () => {
    const bytes = await bundled((d) => {
      writeFileSync(path.join(d, "clip.mp4"), "video");
      writeFileSync(path.join(d, "result.json"), JSON.stringify(recorded));
    });
    const into = path.join(root, "out-ok");
    expect(await receiveComposed(job, into, sending(bytes))).toEqual({ recording: recorded });
    expect(readFileSync(path.join(into, "clip.mp4"), "utf8")).toBe("video");
    expect(readdirSync(root)).not.toContain("out-ok.bundle");
  });

  it("takes a failed run's result with no clip, naming the step it failed in", async () => {
    const failed = { kind: "failed", failedStep: "2. Change the price", error: "expected 3.20", steps: [] };
    const bytes = await bundled((d) => writeFileSync(path.join(d, "result.json"), JSON.stringify(failed)));
    expect(await receiveComposed(job, path.join(root, "out-failed"), sending(bytes))).toEqual({ recording: failed });
  });

  it("refuses a result that says it was recorded without its clip, or isn't one", async () => {
    const noClip = await bundled((d) => writeFileSync(path.join(d, "result.json"), JSON.stringify(recorded)));
    expect(await receiveComposed(job, path.join(root, "out-noclip"), sending(noClip))).toEqual({ error: "its recording came back without its clip" });
    const junk = await bundled((d) => writeFileSync(path.join(d, "result.json"), '{"kind":"recorded","durationMs":"long"}'));
    expect(await receiveComposed(job, path.join(root, "out-junk"), sending(junk))).toEqual({ error: "its recording came back with a result that isn't one" });
  });

  it("says why, in fixed words, where composing failed on the Mac", async () => {
    const bytes = await bundled((d) => writeFileSync(path.join(d, "result.json"), JSON.stringify({ error: "the clip couldn't be composed on the Mac: ffmpeg failed" })));
    expect(await receiveComposed(job, path.join(root, "out-err"), sending(bytes))).toEqual({ error: "the clip couldn't be composed on the Mac: ffmpeg failed" });
  });

  it("refuses a bundle that names a path outside its directory, and leaves nothing of it", async () => {
    const evil = Buffer.concat([Buffer.from(`${JSON.stringify({ path: "../escape", size: 1 })}\n`), Buffer.from("x")]);
    const into = path.join(root, "out-evil");
    const got = await receiveComposed(job, into, sending(evil));
    expect(got).toEqual({ error: "its recording was refused: the recording names a path outside its own directory" });
    expect(readdirSync(into)).toEqual([]);
  });

  it("refuses one past the cap without keeping what came", async () => {
    const huge = Readable.toWeb(
      Readable.from(
        (function* () {
          for (let i = 0; i < 65; i++) yield Buffer.alloc(1024 ** 2);
        })(),
      ),
    ) as ReadableStream<Uint8Array>;
    const into = path.join(root, "out-huge");
    expect(await receiveComposed(job, into, async () => ({ name: "r", contentType: "x", body: huge }))).toEqual({ error: "its recording was past the 64 MiB a Mac hands back" });
    expect(readdirSync(root)).not.toContain("out-huge.bundle");
  });

  it("says why there is nothing, where the Mac kept none, kept the raw run, or can't send it", async () => {
    expect(await receiveComposed({ id: "j", result: {} } as unknown as MacJob, path.join(root, "x"))).toEqual({ error: "the Mac kept no composed recording of the run" });
    expect(await receiveComposed({ id: "j", result: { record: true } } as unknown as MacJob, path.join(root, "y"))).toEqual({
      error: "its Mac's agent is older than the one that composes a recording in its job (AFK-3651)",
    });
    const gone = async () => {
      throw new Error("the Mac is gone");
    };
    expect(await receiveComposed(job, path.join(root, "out-gone"), gone)).toEqual({ error: "its recording couldn't be fetched from the Mac" });
  });
});

describe("the agent's bundle (AFK-3651)", () => {
  it("sends plain files only, and refuses a folder or a link rather than sending part of it", async () => {
    await expect(
      bundled((d) => {
        writeFileSync(path.join(d, "clip.mp4"), "v");
        symlinkSync("/etc/hosts", path.join(d, "result.json"));
      }),
    ).rejects.toThrow();
    await expect(bundled((d) => mkdirSync(path.join(d, "blob")))).rejects.toThrow("is not a plain file");
  });
});

describe("a simulator recording's timing, kept on its job (AFK-12848)", () => {
  const timing = { zero: 1_800_000_000_200, stopped: null, firstFrameAt: 1_800_000_000_200, anchor: "zero" as const, taps: [{ down: 1_800_000_001_600, changed: 1_800_000_001_640, gapMs: 40 }] };
  const made = () => createMacJob({ kind: "test", sessionId: null, todoRef: null, label: "a recording", needs: {}, spec: { ref: "landing/record-0123456789ab" } });

  it("merges the block into the ended job's result, keeping what the agent reported, so the store holds it", async () => {
    const job = await made();
    const ended = { ...job, result: { composed: true, exitCode: 0 } };
    await keepTiming(ended, { recording: { kind: "recorded", durationMs: 4000, steps: [], taps: 1, timing } });
    expect((await getMacJob(job.id))?.result).toEqual({ composed: true, exitCode: 0, timing });
  });

  it("writes nothing for a recording with no block, or one that didn't record", async () => {
    const job = await made();
    const ended = { ...job, result: { composed: true } };
    await keepTiming(ended, { recording: { kind: "recorded", durationMs: 4000, steps: [] } });
    await keepTiming(ended, { recording: { kind: "failed", failedStep: null, error: null, steps: [] } });
    await keepTiming(ended, { error: "its recording couldn't be fetched from the Mac" });
    await keepTiming(ended, null);
    expect((await getMacJob(job.id))?.result).toEqual(job.result);
  });

  it("lets a write that fails go, so it never decides the check", async () => {
    await expect(keepTiming({ id: "job-gone", result: null }, { recording: { kind: "recorded", durationMs: 1, steps: [], timing } }, async () => {
      throw new Error("the store is away");
    })).resolves.toBeUndefined();
  });
});
