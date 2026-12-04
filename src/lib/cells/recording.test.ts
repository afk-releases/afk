import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { expectRecording, kitArchive, receiveRecording, RECORDING_MAX_BYTES, recordingOutcome, unpack } from "./recording";

/**
 * A record run's route back from a cell (AFK-3519), on the hub's side: the
 * token bound to one run in one cell, once; the cap; and a bundle unpacked
 * only as plain files inside the run's own directory.
 */

const bundleOf = (files: { path: string; data: string | Buffer; size?: number }[]) =>
  Buffer.concat(files.flatMap((f) => [Buffer.from(JSON.stringify({ path: f.path, size: f.size ?? Buffer.byteLength(f.data) }) + "\n"), Buffer.from(f.data)]));
const streamOf = (b: Buffer) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < b.length; i += 64 * 1024) c.enqueue(new Uint8Array(b.subarray(i, i + 64 * 1024)));
      c.close();
    },
  });
const fresh = () => {
  const root = mkdtempSync(path.join(tmpdir(), "afk-recv-"));
  const dir = path.join(root, "out");
  mkdirSync(dir);
  return { root, dir };
};

describe("a recording received from a cell (AFK-3519)", () => {
  it("keeps the run's files in its own directory, once, from the cell it was asked of", async () => {
    const { root, dir } = fresh();
    const token = expectRecording("cell-a", dir);
    const body = bundleOf([
      { path: "clip.mp4", data: "mp4" },
      { path: "result.json", data: '{"kind":"no-run"}' },
    ]);
    expect((await receiveRecording("cell-b", token, streamOf(body))).status).toBe(404);
    expect(await receiveRecording("cell-a", token, streamOf(body))).toEqual({ status: 200, text: "kept 2 file(s), 20 bytes" });
    expect((await receiveRecording("cell-a", token, streamOf(body))).status).toBe(404);
    expect(readdirSync(dir).sort()).toEqual(["clip.mp4", "result.json"]);
    expect(readFileSync(path.join(dir, "clip.mp4"), "utf8")).toBe("mp4");
    // The bundle itself is gone, and the token closes once read.
    expect(readdirSync(root)).toEqual(["out"]);
    expect(recordingOutcome(token)).toEqual({ received: { files: 2, bytes: 20 } });
    expect(recordingOutcome(token)).toEqual({ error: "its recording never reached the hub" });
  });

  it("reads a body it expects nothing under to its end before refusing it, so the agent hears why (AFK-5880)", async () => {
    // Answered first, the refusal closed the connection under the agent's write, which then said `write EPIPE` in place of why.
    let read = 0;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (++pulls > 8) return c.close();
        read += 64 * 1024;
        c.enqueue(new Uint8Array(64 * 1024));
      },
    });
    expect(await receiveRecording("cell-a", "n".repeat(32), body)).toEqual({ status: 404, text: "no run is waiting on that recording from this cell" });
    expect(read).toBe(8 * 64 * 1024);
    expect(pulls).toBe(9);
  });

  it("says a recording that never came, and one that was refused, by why", async () => {
    const { dir } = fresh();
    expect(recordingOutcome(expectRecording("cell-a", dir))).toEqual({ error: "its recording never reached the hub" });
    const token = expectRecording("cell-a", dir);
    expect(await receiveRecording("cell-a", token, streamOf(bundleOf([{ path: "../x", data: "x" }])))).toEqual({ status: 400, text: "the recording names a path outside its own directory" });
    expect(recordingOutcome(token)).toEqual({ error: "the recording names a path outside its own directory" });
  });

  it("refuses one past the cap, keeping none of it", async () => {
    const { root, dir } = fresh();
    const token = expectRecording("cell-a", dir);
    const big = Buffer.concat([Buffer.from(JSON.stringify({ path: "clip.mp4", size: RECORDING_MAX_BYTES }) + "\n"), Buffer.alloc(RECORDING_MAX_BYTES)]);
    const r = await receiveRecording("cell-a", token, streamOf(big));
    expect(r).toEqual({ status: 413, text: "the recording was past the 64 MiB a cell hands back" });
    expect(readdirSync(dir)).toEqual([]);
    expect(readdirSync(root)).toEqual(["out"]);
  });

  it("refuses a bundle naming anything but a plain file inside the run's own directory, and leaves the directory empty", async () => {
    const cases: [Buffer, string][] = [
      [bundleOf([{ path: "/etc/passwd", data: "x" }]), "the recording names a path outside its own directory"],
      [bundleOf([{ path: "a/../../x", data: "x" }]), "the recording names a path outside its own directory"],
      [bundleOf([{ path: "a//b", data: "x" }]), "the recording names a path outside its own directory"],
      [bundleOf([{ path: "a\\b", data: "x" }]), "the recording names a path outside its own directory"],
      [bundleOf([{ path: "a", data: "x" }, { path: "a", data: "y" }]), "the recording names a twice"],
      [bundleOf([{ path: "a", data: "x" }, { path: "a/b", data: "y" }]), "the recording names a/b under a file"],
      [bundleOf([{ path: "a/b", data: "x" }, { path: "a", data: "y" }]), "the recording names a where a directory is"],
      [bundleOf([{ path: "a", data: "x", size: 5 }]), "the recording's a isn't the size it says"],
      [Buffer.from("not a header"), "the recording's bundle has a header that isn't one"],
      [Buffer.concat([Buffer.from("{nope}\n")]), "the recording's bundle has a header that isn't one"],
    ];
    for (const [body, error] of cases) {
      const { dir } = fresh();
      const token = expectRecording("cell-a", dir);
      expect(await receiveRecording("cell-a", token, streamOf(body)), error).toEqual({ status: 400, text: error });
      expect(readdirSync(dir)).toEqual([]);
    }
  });

  it("unpacks nested paths, and an empty bundle as no files", async () => {
    const { root, dir } = fresh();
    writeFileSync(path.join(root, "b"), bundleOf([{ path: "blob/report.zip", data: Buffer.from([1, 2, 3]) }]));
    expect(await unpack(path.join(root, "b"), dir)).toEqual({ files: 1, bytes: 3 });
    expect([...readFileSync(path.join(dir, "blob", "report.zip"))]).toEqual([1, 2, 3]);
    writeFileSync(path.join(root, "e"), "");
    expect(await unpack(path.join(root, "e"), path.join(root, "empty"))).toEqual({ files: 0, bytes: 0 });
  });
});

describe("afk's kit, offered to a record run's pod (AFK-3519)", () => {
  it("is a ustar a tar unpacks to the kit's plain files, read-only, with no extended header", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-kit-"));
    const kit = path.join(root, "kit");
    mkdirSync(kit);
    writeFileSync(path.join(kit, "preload.cjs"), "require('./pace.cjs');\n");
    writeFileSync(path.join(kit, "pace.cjs"), "x".repeat(1000));
    mkdirSync(path.join(kit, "sub"));
    const tar = await kitArchive(kit);
    expect(tar.length % 512).toBe(0);
    writeFileSync(path.join(root, "kit.tar"), tar);
    expect(execFileSync("tar", ["-tvf", path.join(root, "kit.tar")], { cwd: root, encoding: "utf8" })).toMatch(/^-r--r--r-- .*pace\.cjs\n-r--r--r-- .*preload\.cjs\n$/);
    const into = path.join(root, "into");
    mkdirSync(into);
    execFileSync("tar", ["-xf", path.join(root, "kit.tar"), "-C", into], { cwd: root });
    expect(readdirSync(into).sort()).toEqual(["pace.cjs", "preload.cjs"]);
    expect(readFileSync(path.join(into, "pace.cjs"), "utf8")).toBe("x".repeat(1000));
    expect(existsSync(path.join(into, "sub"))).toBe(false);
  });
});
