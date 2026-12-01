import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAsset } from "./store/bound/assets";
import { getDesignPdf, listDesignStills } from "./store/bound/designs";
import { createProduct } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { serve } from "./docs-mcp";
import { BY_HUMAN } from "./domain/todos";
import { RunnerLink, splitOptions } from "./runner-link";
import { prepareCall } from "./runner-uploads";
import { todoDocsTools } from "./tools/docs";
import { UPLOADS_META } from "./upload-protocol";
import { sessionUploads } from "./uploads";

/**
 * A session in a cell attaching what it made (AFK-962), end to end on the
 * hub's side: the runner's prepared call answered through the session's
 * link, as `/api/runner/<id>/mcp/<name>` does, on a hub. The browser and
 * ffmpeg halves are `runner-uploads.browser.test.ts`'s.
 */

let n = 0;
const pod = mkdtempSync(path.join(os.tmpdir(), "afk-pod-"));
const tools = { root: pod };

async function hub() {
  const product = await createProduct(`Cell uploads ${++n}`);
  const todo = await createTodo(product.id, "Attach it", BY_HUMAN);
  const session = await createSession("product", product.id, "a Do in a cell");
  const link = new RunnerLink(session.id, "t", 0);
  link.bind(splitOptions({ mcpServers: { harness: await serve(await todoDocsTools(product.id, todo.id, session.id), "harness") } }).callbacks);
  let id = 0;
  const call = async (name: string, args: Record<string, unknown>, prepare = true) => {
    const message = { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } };
    const sent = prepare ? (await prepareCall(message, tools)).message : message;
    const answer = (await link.mcp("harness", sent, `call-${session.id}-${id}`)) as { result: { content: { text: string }[]; isError?: boolean } };
    const text = answer.result.content[0].text;
    return { error: answer.result.isError ? text : null, value: answer.result.isError ? null : JSON.parse(text) };
  };
  return { session, todo, call };
}

beforeEach(() => vi.stubEnv("AFK_HUB", "1"));
afterEach(() => vi.unstubAllEnvs());

describe("a session in a cell, on a hub", () => {
  it("attaches a file from its pod, and the hub keeps none of it afterwards", async () => {
    const { session, call } = await hub();
    const shot = path.join(pod, "shot.png");
    writeFileSync(shot, await sharp({ create: { width: 40, height: 20, channels: 3, background: "#0a0" } }).png().toBuffer());
    const { value } = await call("add_asset", { path: shot, name: "A shot" });
    expect(value.reference).toMatch(/^!\[A shot\]\(asset:/);
    expect((await getAsset(value.id))!.mediaType).toBe("image/png");
    expect(existsSync(sessionUploads(session.id)) ? (await import("node:fs")).readdirSync(sessionUploads(session.id)) : []).toEqual([]);
  });

  it("refuses a path on the hub's own disk, however it is named", async () => {
    const { session, call } = await hub();
    const secret = path.join(mkdtempSync(path.join(os.tmpdir(), "afk-hub-home-")), "hub-fixture.token");
    writeFileSync(secret, "sk-ant-not-yours");
    // Sent as the pod's runner would never send it: unprepared, naming the hub's file.
    const { error } = await call("add_asset", { path: secret }, false);
    expect(error).toMatch(/not a file this hub holds for you/);
    // And through another session's uploads.
    const other = await createSession("product", (await createProduct(`Other ${++n}`)).id, "another");
    const theirs = path.join(sessionUploads(other.id), "c", "0", "x.png");
    mkdirSync(path.dirname(theirs), { recursive: true });
    writeFileSync(theirs, "x");
    expect((await call("add_asset", { path: theirs }, false)).error).toMatch(/not a file this hub holds/);
    expect(session.id).not.toBe(other.id);
  });

  it("publishes a design with the stills and PDF its cell drew, and draws nothing itself", async () => {
    const dir = path.join(pod, `design-${n}`);
    mkdirSync(dir);
    writeFileSync(path.join(dir, "design.json"), JSON.stringify({ title: "T", boards: [{ file: "a.html", title: "A", frame: "desk", w: 400, h: 300 }], notes: [] }));
    writeFileSync(path.join(dir, "a.html"), "<p>a</p>");
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "publish_design", arguments: { dir, note: "first" } } };
    const prepared = (await prepareCall(message, tools)).message as { params: { _meta: Record<string, { rendered?: unknown }[]> } };
    // What a cell's browser drew, whatever this machine has.
    const png = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#080" } }).png().toBuffer();
    prepared.params._meta[UPLOADS_META][0].rendered = {
      stills: [{ board: "a.html", data: png.toString("base64") }, { board: "not-a-board.html", data: png.toString("base64") }],
      pdf: Buffer.from("%PDF-1.7 drawn in the cell").toString("base64"),
      heights: [],
      missing: [],
      noPdf: null,
    };
    const { session } = await hub();
    const link = new RunnerLink(session.id, "t", 0);
    const product = await createProduct(`Cell design ${++n}`);
    const todo = await createTodo(product.id, "Draw it", BY_HUMAN);
    link.bind(splitOptions({ mcpServers: { harness: await serve(await todoDocsTools(product.id, todo.id, session.id), "harness") } }).callbacks);
    const answer = (await link.mcp("harness", prepared, "call-design")) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(answer.result.isError).toBeFalsy();
    const out = JSON.parse(answer.result.content[0].text);
    expect(out.stills).toHaveLength(1);
    expect(await listDesignStills(out.design, 1)).toEqual(["a.html"]);
    expect((await getDesignPdf(out.design, 1))!.toString()).toBe("%PDF-1.7 drawn in the cell");
  });

  it("says a version came without stills where its cell sent none", async () => {
    const dir = path.join(pod, `bare-${n}`);
    mkdirSync(dir);
    writeFileSync(path.join(dir, "design.json"), JSON.stringify({ title: "T", boards: [{ file: "a.html", title: "A", frame: "desk", w: 400, h: 300 }], notes: [] }));
    writeFileSync(path.join(dir, "a.html"), "<p>a</p>");
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "publish_design", arguments: { dir, note: "first" } } };
    const prepared = (await prepareCall(message, tools)).message as { params: { _meta: Record<string, { rendered?: unknown }[]> } };
    delete prepared.params._meta[UPLOADS_META][0].rendered;
    const { session } = await hub();
    const product = await createProduct(`Cell bare ${++n}`);
    const todo = await createTodo(product.id, "Draw it", BY_HUMAN);
    const link = new RunnerLink(session.id, "t", 0);
    link.bind(splitOptions({ mcpServers: { harness: await serve(await todoDocsTools(product.id, todo.id, session.id), "harness") } }).callbacks);
    const answer = (await link.mcp("harness", prepared, "call-bare")) as { result: { content: { text: string }[] } };
    const out = JSON.parse(answer.result.content[0].text);
    expect(out.noStills[0]).toMatch(/a hub draws no design/);
    expect(out.noPdf).toMatch(/a hub draws no design/);
  });

  it("answers a call past the cap as the tool's refusal, not a failure the runner retries", async () => {
    const { session } = await hub();
    const link = new RunnerLink(session.id, "t", 0);
    link.bind(splitOptions({ mcpServers: { harness: await serve([], "harness") } }).callbacks);
    const big = Buffer.alloc(65 * 1024 * 1024).toString("base64");
    const message = {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "add_asset", arguments: { path: "/pod/x" }, _meta: { [UPLOADS_META]: [{ at: "/pod/x", kind: "file", files: [{ rel: "", data: big }] }] } },
    };
    expect(await link.mcp("harness", message, "call-big")).toMatchObject({ id: 9, result: { isError: true, content: [{ text: expect.stringMatching(/at most 64 MB/) }] } });
  });
});
