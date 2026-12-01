import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UPLOADS_ROOT } from "./repo-path";
import { UPLOADS_META, type UploadEntry } from "./upload-protocol";
import { assertHostPath, HELD_VALUE, materialise, renderedFor, sessionUploads, takeHeld } from "./uploads";
import { namedPaths } from "./upload-protocol";

/** A pod's uploads (AFK-962): written as a call arrives, pointed at, and gone once it is answered. */

const b64 = (s: string) => Buffer.from(s).toString("base64");
const call = (name: string, args: Record<string, unknown>, entries: UploadEntry[], meta: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name, arguments: args, _meta: { ...meta, [UPLOADS_META]: entries } },
});
type Out = { params: { arguments: Record<string, unknown>; _meta?: Record<string, unknown> } };

afterEach(() => vi.unstubAllEnvs());

describe("materialise", () => {
  it("holds put_in_copy's values in memory for the call alone, writing nothing to disk (AFK-7610)", async () => {
    expect(namedPaths("put_in_copy", { values: [{ key: "a", file: "/pod/key" }, { key: "b", file: "/pod/whsec" }, { key: "c" }] })).toEqual([
      { at: "/pod/key", kind: "file" },
      { at: "/pod/whsec", kind: "file" },
    ]);
    const before = existsSync(sessionUploads("s-put")) ? (await import("node:fs")).readdirSync(sessionUploads("s-put")) : [];
    const { message, done } = await materialise("s-put", call("put_in_copy", { environment: "do-copy-0000000-0000", secret: "x", values: [{ key: "a", file: "/pod/key" }] }, [
      { at: "/pod/key", kind: "file", files: [{ rel: "", data: b64("sk_test_fixture") }] },
    ]));
    const out = message as Out;
    expect(out.params._meta).toBeUndefined();
    const at = (out.params.arguments.values as { file: string }[])[0].file;
    expect(at.startsWith(HELD_VALUE)).toBe(true);
    expect(takeHeld("s-put", at)?.toString()).toBe("sk_test_fixture");
    // Another session can't read it, nor can a path that names a file.
    expect(takeHeld("s-other", at)).toBeNull();
    expect(takeHeld("s-put", "/pod/key")).toBeNull();
    expect(existsSync(sessionUploads("s-put")) ? (await import("node:fs")).readdirSync(sessionUploads("s-put")) : []).toEqual(before);
    await done();
    expect(takeHeld("s-put", at)).toBeNull();
    await expect(materialise("s-put", call("put_in_copy", { values: [] }, [{ at: "/pod/d", kind: "dir", files: [{ rel: "a", data: b64("x") }] }]))).rejects.toThrow(/one file/);
  });

  it("writes a file under the session's own uploads, points the argument at it, and strips the bytes", async () => {
    const { message, done } = await materialise("s1", call("add_asset", { path: "/pod/shot.png", name: "x" }, [
      { at: "/pod/shot.png", kind: "file", files: [{ rel: "", data: b64("png bytes") }] },
    ], { other: 1 }));
    const out = message as Out;
    const file = out.params.arguments.path as string;
    expect(file.startsWith(sessionUploads("s1") + path.sep)).toBe(true);
    expect(path.basename(file)).toBe("shot.png");
    expect(readFileSync(file, "utf8")).toBe("png bytes");
    expect(out.params.arguments.name).toBe("x");
    expect(out.params._meta).toEqual({ other: 1 });
    await done();
    expect(existsSync(file)).toBe(false);
  });

  it("writes a folder with its tree and the stills drawn beside it", async () => {
    const rendered = { stills: [], pdf: null, heights: ["h"], missing: [], noPdf: "none" };
    const { message, done } = await materialise("s1", call("publish_design", { dir: "/pod/d", note: "n" }, [
      { at: "/pod/d", kind: "dir", files: [{ rel: "design.json", data: b64("{}") }, { rel: "a/b.html", data: b64("<p>") }], rendered },
    ]));
    const dir = (message as Out).params.arguments.dir as string;
    expect(readFileSync(path.join(dir, "a/b.html"), "utf8")).toBe("<p>");
    expect(await renderedFor(dir)).toEqual(rendered);
    expect((message as Out).params._meta).toBeUndefined();
    await done();
  });

  it("refuses a composed clip, which nothing sends since attach_recording went (AFK-3480)", async () => {
    await expect(materialise("s1", call("add_asset", { path: "/pod/a.mp4" }, [
      { at: "/pod/a.mp4", kind: "clip", files: [{ rel: "", data: b64("mp4") }] } as unknown as UploadEntry,
    ]))).rejects.toThrow(/names no path/);
  });

  it("refuses a path that climbs out of its folder, and writes nothing", async () => {
    await expect(materialise("s2", call("publish_design", { dir: "/pod/d" }, [
      { at: "/pod/d", kind: "dir", files: [{ rel: "../../escape", data: b64("x") }] },
    ]))).rejects.toThrow(/no clean path/);
    expect(existsSync(path.join(UPLOADS_ROOT, "escape"))).toBe(false);
  });

  it("refuses a call past the cap", async () => {
    const big = Buffer.alloc(65 * 1024 * 1024).toString("base64");
    await expect(materialise("s3", call("add_asset", { path: "/pod/x" }, [
      { at: "/pod/x", kind: "file", files: [{ rel: "", data: big }] },
    ]))).rejects.toThrow(/at most 64 MB/);
  });

  it("hands back a call with no uploads as it came", async () => {
    const msg = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_todo", arguments: { todo_id: "A-1" } } };
    expect((await materialise("s1", msg)).message).toBe(msg);
  });
});

describe("assertHostPath", () => {
  it("lets a Mac's session name its own files", () => {
    vi.stubEnv("AFK_HUB", "");
    expect(() => assertHostPath("s1", "/Users/someone/shot.png")).not.toThrow();
  });

  it("holds a hub's session to what its runner sent with the call", () => {
    vi.stubEnv("AFK_HUB", "1");
    const own = path.join(sessionUploads("s1"), "c", "0", "shot.png");
    expect(() => assertHostPath("s1", own)).not.toThrow();
    expect(() => assertHostPath("s1", "/data/home/.afk/accounts/hub-fixture.token")).toThrow(/not a file this hub holds/);
    expect(() => assertHostPath("s2", own)).toThrow(/not a file this hub holds/);
    expect(() => assertHostPath("s1", path.join(sessionUploads("s1"), "..", "s2", "x"))).toThrow();
    expect(() => assertHostPath(null, own)).toThrow();
  });
});

describe("renderedFor", () => {
  it("reads nothing beside a folder outside the uploads", async () => {
    const dir = path.join(UPLOADS_ROOT, "..", "elsewhere");
    writeFileSync(`${dir}.render.json`, "{}");
    expect(await renderedFor(dir)).toBeNull();
  });
});
