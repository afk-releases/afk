import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as tool from "../../runner/afk-tool.mjs";
import { z } from "zod";
import { writeAfkToolConfig } from "./cli-secret-files";
import { strictSchema } from "./harness-tool";
import { everySurface } from "./tools/whole-catalogue";
import { CALL_ID_HEADER, clientCall, VIA_COMMAND, VIA_HEADER } from "./runner-protocol";

/**
 * `afk-tool` (AFK-7502), run as a session's shell runs it, against a stand-in
 * for the runner's loopback that records every request it is sent, and a
 * stand-in for the hub that nothing should reach.
 */

const SCRIPT = path.resolve(import.meta.dirname, "../../runner/afk-tool.mjs");
const TOKEN = "runner-token-7502-do-not-print";

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: { method?: string; params?: { name?: string; arguments?: unknown } } };

const TOOLS = [
  {
    name: "read_todo",
    description: "Read one todo in full. Takes a ref.",
    inputSchema: { type: "object", properties: { todo_id: { type: "string", description: "A ref or an id" }, history: { type: "object" } }, required: ["todo_id"] },
  },
  { name: "end_session", description: "End this session.", inputSchema: { type: "object", properties: {} } },
];

/** A one-pixel PNG and a PDF's first bytes, as `read_asset` and `read_design` hand them back (AFK-10001). */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n", "latin1");
const ASSET_ANSWER = [
  { type: "text", text: "the board's HTML" },
  { type: "image", data: PNG.toString("base64"), mimeType: "image/png" },
  { type: "resource", resource: { uri: "/api/assets/a1b2", mimeType: "application/pdf", blob: PDF.toString("base64") } },
];

let dir: string;
let loopback: http.Server;
let hub: http.Server;
let port: number;
let hubUrl: string;
const seen: Seen[] = [];
const hubSeen: string[] = [];
/** What the stand-in does to the next `tools/call`: drop its connection, or hold its answer until told. */
let next: { drop?: number; hold?: Promise<void> } = {};

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "afk-tool-"));
  loopback = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Seen["body"];
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401).end();
      if (body.method === "tools/list") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: TOOLS } }));
      if (body.method !== "tools/call") return void res.writeHead(200).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
      if (next.drop) {
        next.drop--;
        return void req.socket.destroy();
      }
      await next.hold;
      const name = body.params?.name;
      const reply =
        name === "read_asset"
          ? { result: { content: ASSET_ANSWER } }
          : name === "read_todo"
          ? { result: { content: [{ type: "text", text: `{"ref":"${(body.params?.arguments as { todo_id: string }).todo_id}"}` }] } }
          : name === "end_session"
            ? { result: { content: [{ type: "text", text: "This session can't end yet." }], isError: true } }
            : { error: { code: -32602, message: `no tool named ${name}` } };
      // A tool call's answer comes as an event stream, as the runner's does.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`: held\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, ...reply })}\n\n`);
    });
  });
  hub = http.createServer((req, res) => {
    hubSeen.push(req.url ?? "");
    res.writeHead(500).end();
  });
  await new Promise<void>((r) => loopback.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
  port = (loopback.address() as AddressInfo).port;
  hubUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
});

afterAll(() => {
  loopback.close();
  hub.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  seen.length = 0;
  next = {};
});

/** The file the runner writes, at mode 600, and a session's environment naming it beside the hub's own address. */
function session(file = path.join(dir, "runner-ab12cd34.afk-tool.json")) {
  writeAfkToolConfig(file, port, TOKEN);
  return { PATH: process.env.PATH ?? "", AFK_TOOL_CONFIG: file, AFK_URL: hubUrl, AFK_SESSION_ID: "7a0c4f8e-0000-4000-8000-000000000000" };
}

type Ran = { code: number; stdout: string; stderr: string; pid: number };

/** The command under node, as its wrapper runs it, with `stdin` written to it. */
function run(args: string[], env: Record<string, string>, stdin = "", whileRunning?: (pid: number) => Promise<void>): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", SCRIPT, ...args], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr, pid: child.pid ?? 0 }));
    child.stdin.end(stdin);
    if (whileRunning) void whileRunning(child.pid ?? 0);
  });
}

describe("afk-tool's forms (AFK-7502)", () => {
  it("lists one line per tool the session is served, read through the loopback", async () => {
    const r = await run(["list"], session());
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(r.stdout).toBe("read_todo\tRead one todo in full.\nend_session\tEnd this session.\n");
    expect(seen.map((s) => s.body.method)).toEqual(["tools/list"]);
  });

  it("gives a tool's description and arguments, and refuses one it isn't served", async () => {
    const r = await run(["help", "read_todo"], session());
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Read one todo in full. Takes a ref.");
    expect(r.stdout).toContain("  todo_id (required): string - A ref or an id\n");
    expect(r.stdout).toContain("  history (optional): object\n");
    const none = await run(["help", "make_coffee"], session());
    expect(none).toMatchObject({ code: 2, stdout: "" });
    expect(none.stderr).toContain("no tool named make_coffee");
  });

  it("calls a tool with the JSON object on stdin, printing the result, 0 when done and 1 when the tool refused", async () => {
    const done = await run(["read_todo"], session(), '{"todo_id": "AFK-7502"}\n');
    expect(done).toMatchObject({ code: 0, stdout: '{"ref":"AFK-7502"}\n', stderr: "" });
    expect(seen.at(-1)!.body).toMatchObject({ method: "tools/call", params: { name: "read_todo", arguments: { todo_id: "AFK-7502" } } });
    const refused = await run(["end_session"], session());
    expect(refused).toMatchObject({ code: 1, stdout: "This session can't end yet.\n" });
    expect(seen.at(-1)!.body.params).toEqual({ name: "end_session", arguments: {} });
    const unknown = await run(["make_coffee"], session(), "{}");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("no tool named make_coffee");
  });

  it("exits 2 on a usage error, stdin that isn't one JSON object, or a runner it can't reach", async () => {
    for (const args of [[], ["list", "extra"], ["read_todo", "AFK-1"], ["--port"]]) {
      const r = await run(args, session());
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("usage: afk-tool");
    }
    expect((await run(["read_todo"], session(), "not json")).code).toBe(2);
    expect((await run(["read_todo"], session(), "[1]")).stderr).toContain("one JSON object");
    const gone = path.join(dir, "gone.json");
    writeFileSync(gone, JSON.stringify({ url: "http://127.0.0.1:1", token: TOKEN }));
    const unreached = await run(["list"], { ...session(), AFK_TOOL_CONFIG: gone, AFK_TOOL_RETRY_MS: "1000" });
    expect(unreached.code).toBe(2);
    expect(unreached.stderr).toContain("couldn't reach the runner");
  });
});

describe("afk-tool writes an image or a PDF to a file and prints its path (AFK-10001)", () => {
  it("prints text as text, and an image's and a PDF's path, type and size, never base64", async () => {
    const scratch = mkdtempSync(path.join(dir, "scratch-"));
    const r = await run(["read_asset"], { ...session(), AFK_SCRATCH: scratch }, '{"asset_id": "a1b2"}');
    expect(r).toMatchObject({ code: 0, stderr: "" });
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("the board's HTML");
    expect(r.stdout).not.toContain(PNG.toString("base64"));
    expect(r.stdout).not.toContain(PDF.toString("base64"));
    const image = lines[1].match(/^image: (\S+) \(image\/png, 70 bytes\): open it with your read tool$/);
    const pdf = lines[2].match(new RegExp(`^file: (\\S+) \\(application/pdf, ${PDF.length} bytes, from /api/assets/a1b2\\): open it with your read tool$`));
    expect(image, lines[1]).not.toBeNull();
    expect(pdf, lines[2]).not.toBeNull();
    for (const [m, bytes, ext] of [[image!, PNG, ".png"], [pdf!, PDF, ".pdf"]] as const) {
      expect(path.dirname(m[1])).toBe(path.join(scratch, "afk-tool"));
      expect(m[1].endsWith(ext)).toBe(true);
      expect(readFileSync(m[1]).equals(bytes)).toBe(true);
      expect(statSync(m[1]).mode & 0o777).toBe(0o600);
    }
    expect(statSync(path.join(scratch, "afk-tool")).mode & 0o777).toBe(0o700);
  });

  it("writes them to a directory of its own where the session has no scratch", async () => {
    const r = await run(["read_asset"], session(), '{"asset_id": "a1b2"}');
    expect(r.code).toBe(0);
    const file = r.stdout.match(/^image: (\S+) /m)![1];
    expect(path.basename(path.dirname(file))).toMatch(/^afk-tool-/);
    expect(readFileSync(file).equals(PNG)).toBe(true);
    rmSync(path.dirname(file), { recursive: true, force: true });
  });
});

/**
 * What `afk-tool help` says of a tool a Do is served (AFK-8207): six replays
 * on the command sent `wait_for` without its `why`, `pinned_copy` an `end`
 * of `true`, and `ask_questions` past its caps, written from a help that
 * marked none of them. Read from the inputs MCP serves, so a bound MCP
 * leaves unsaid (a title's, AFK-1353) stays unsaid here too.
 */
describe("afk-tool help marks required fields, types and caps (AFK-8207)", async () => {
  const served = (await everySurface()).filter((e) => e.surface === "do").map(({ tool: t }) => ({ name: t.name, description: "", inputSchema: z.toJSONSchema(strictSchema(t.schema)) }));
  const help = async (name: string) => {
    let text = "";
    expect(await tool.main(["help", name], { out: (s) => (text += s), serve: async () => ({ tools: served }) })).toBe(0);
    // The descriptions are the tools' own, pinned elsewhere: what is pinned here is the marks.
    return text.split("\n").map((l) => l.replace(/ - .*$/, ""));
  };

  it("marks wait_for's why as required, and verify's fields beneath it with their caps", async () => {
    const lines = await help("wait_for");
    expect(lines).toContain("  why (required): string, 1 to 200 characters");
    expect(lines).toContain("  verify (optional): object");
    expect(lines).toContain("    branch (required): string, 1 to 200 characters");
    expect(lines).toContain("    proof (required): string, 1 to 20000 characters");
    expect(lines).toContain("    disputes (optional): array of at most 30 items, each object");
    expect(lines).toContain("      finding (required): string, 1 to 10 characters");
    expect(lines).toContain("  commit (optional): string, matching ^[0-9a-f]{7,40}$");
    expect(lines).toContain("    scope (required): one of \"product\", \"client\"");
    expect(lines).toContain("  room (optional): true");
  });

  it("gives pinned_copy's end as a string, never a boolean", async () => {
    const lines = await help("pinned_copy");
    expect(lines).toContain("  end (optional): string, 1 to 64 characters");
    expect(lines).toContain("  mac (optional): boolean");
  });

  it("gives ask_questions' caps on each question, header and option", async () => {
    const lines = await help("ask_questions");
    expect(lines).toContain("  questions (optional): array of 1 to 4 items, each object");
    expect(lines).toContain("  teams (optional): array of 1 to 4 items, each object");
    expect(lines).toContain("    question (required): string, 1 to 800 characters");
    expect(lines).toContain("    header (optional): string, 1 to 20 characters");
    expect(lines).toContain("    options (required): array of 2 to 4 items, each object");
    expect(lines).toContain("      label (required): string, 1 to 100 characters");
    expect(lines).toContain("      tier (optional): integer, 1 to 7");
    // A title's cap is enforced but never served (AFK-1353), so help leaves it unsaid as MCP does.
    expect(lines).toContain("      title (required): string, at least 1 character");
  });

  it("says each kind of bound briefly", () => {
    expect(tool.typeOf({ type: "string", maxLength: 600 })).toBe("string, at most 600 characters");
    expect(tool.typeOf({ type: "string", minLength: 7, maxLength: 7 })).toBe("string, exactly 7 characters");
    expect(tool.typeOf({ type: "string", format: "uri" })).toBe("string, a uri");
    expect(tool.typeOf({ type: "integer", minimum: -9007199254740991, maximum: 9007199254740991 })).toBe("integer");
    expect(tool.typeOf({ type: "number", exclusiveMinimum: 0 })).toBe("number, more than 0");
    expect(tool.typeOf({ type: "array", items: { type: "string" } })).toBe("array, each string");
    expect(tool.typeOf({ anyOf: [{ type: "string", minLength: 1 }, { type: "null" }] })).toBe("string, at least 1 character | null");
  });
});

describe("afk-tool refuses an empty stdin where the tool needs fields (AFK-8207)", () => {
  it("names the heredoc and sends no call, where an unterminated heredoc left stdin empty", async () => {
    for (const stdin of ["", "  \n"]) {
      const r = await run(["read_todo"], session(), stdin);
      expect(r).toMatchObject({ code: 2, stdout: "" });
      expect(r.stderr).toContain("stdin is empty, but read_todo needs todo_id");
      expect(r.stderr).toContain("<<'EOF'");
    }
    expect(seen.map((s) => s.body.method)).toEqual(["tools/list", "tools/list"]);
  });

  it("still sends {} to a tool that needs no field", async () => {
    const r = await run(["end_session"], session());
    expect(r.code).toBe(1);
    expect(seen.at(-1)!.body).toMatchObject({ method: "tools/call", params: { name: "end_session", arguments: {} } });
  });
});

describe("what afk-tool reaches, and where its token goes (AFK-7477's terms)", () => {
  it("reads the URL and the token from the runner's mode-600 file, which names only the loopback", () => {
    const env = session();
    expect(statSync(env.AFK_TOOL_CONFIG).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(env.AFK_TOOL_CONFIG, "utf8"))).toEqual({ url: `http://127.0.0.1:${port}`, token: TOKEN });
    expect(tool.readConfig(env)).toEqual({ origin: `http://127.0.0.1:${port}`, token: TOKEN, browser: false });
  });

  it("reads whether the runner serves the session's browser there too (AFK-10252)", () => {
    const env = session();
    writeAfkToolConfig(env.AFK_TOOL_CONFIG, port, TOKEN, true);
    expect(JSON.parse(readFileSync(env.AFK_TOOL_CONFIG, "utf8"))).toEqual({ url: `http://127.0.0.1:${port}`, token: TOKEN, browser: true });
    expect(tool.readConfig(env)).toEqual({ origin: `http://127.0.0.1:${port}`, token: TOKEN, browser: true });
  });

  it("reaches only /mcp/<server> on the loopback, never /input, /control or the hub", async () => {
    const env = session();
    await run(["list"], env);
    await run(["help", "read_todo"], env);
    await run(["read_todo"], env, '{"todo_id":"AFK-1"}');
    await run(["list"], { ...env, AFK_TOOL_SERVER: "docs" });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /mcp/harness", "POST /mcp/harness", "POST /mcp/harness", "POST /mcp/docs"]);
    expect(hubSeen).toEqual([]);
  });

  it("refuses a file that names anywhere but a port on 127.0.0.1, and sends nothing", async () => {
    for (const url of [hubUrl.replace("127.0.0.1", "localhost"), "https://127.0.0.1:443", "http://10.0.0.1:8080", `${hubUrl}/api/runner`.replace("127.0.0.1", "afk-cell-agent"), "http://127.0.0.1"]) {
      const file = path.join(dir, "elsewhere.json");
      writeFileSync(file, JSON.stringify({ url, token: TOKEN }));
      const r = await run(["list"], { ...session(), AFK_TOOL_CONFIG: file });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("not a port on 127.0.0.1");
    }
    expect(seen).toEqual([]);
    expect(hubSeen).toEqual([]);
    const r = await run(["list"], { PATH: process.env.PATH ?? "" });
    expect(r).toMatchObject({ code: 2, stdout: "" });
    expect(r.stderr).toContain("AFK_TOOL_CONFIG is unset");
  });

  it("never puts the token on its argv, in its environment or on stdout or stderr", async () => {
    let release!: () => void;
    next.hold = new Promise<void>((r) => (release = r));
    const own: { argv?: string; env?: string } = {};
    const r = await run(["read_todo"], session(), '{"todo_id":"AFK-2"}', async (pid) => {
      // Read while the call is held, as `ps` or another process of the uid would.
      for (let i = 0; i < 200 && seen.length === 0; i++) await new Promise((t) => setTimeout(t, 25));
      if (existsSync(`/proc/${pid}`)) {
        own.argv = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        own.env = readFileSync(`/proc/${pid}/environ`, "utf8");
      }
      release();
    });
    expect(r.code).toBe(0);
    for (const text of [r.stdout, r.stderr, own.argv ?? "", own.env ?? ""]) expect(text).not.toContain(TOKEN);
    if (existsSync("/proc/self")) expect(own.argv).toContain("read_todo");
  });
});

describe("afk-tool's call id and mark (AFK-7502)", () => {
  it("sends a call id of its own and the command's mark, the same id again on each retry after a transport error", async () => {
    next.drop = 2;
    const r = await run(["read_todo"], session(), '{"todo_id":"AFK-3"}');
    expect(r).toMatchObject({ code: 0, stdout: '{"ref":"AFK-3"}\n' });
    const calls = seen.filter((s) => s.body.method === "tools/call");
    expect(calls).toHaveLength(3);
    const ids = calls.map((c) => c.headers[CALL_ID_HEADER]);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(ids).size).toBe(1);
    for (const c of calls) expect(c.headers[VIA_HEADER]).toBe(VIA_COMMAND);
    // A list is marked too, but is no call to keep.
    await run(["list"], session());
    expect(seen.at(-1)!.headers).toMatchObject({ [VIA_HEADER]: VIA_COMMAND });
    expect(seen.at(-1)!.headers[CALL_ID_HEADER]).toBeUndefined();
    // Each call mints its own.
    await run(["read_todo"], session(), '{"todo_id":"AFK-4"}');
    expect(seen.at(-1)!.headers[CALL_ID_HEADER]).not.toBe(ids[0]);
  });

  it("names the headers runner-protocol.ts does, which the runner reads with clientCall", () => {
    expect([tool.CALL_ID_HEADER, tool.VIA_HEADER, tool.VIA_COMMAND]).toEqual([CALL_ID_HEADER, VIA_HEADER, VIA_COMMAND]);
    const id = "0c1e7a52-6a35-4bb8-9a0b-0d2a2a2f0c11";
    expect(clientCall({ [CALL_ID_HEADER]: id, [VIA_HEADER]: VIA_COMMAND })).toEqual({ callId: id, passed: { [VIA_HEADER]: VIA_COMMAND } });
    // The CLI's own MCP client sends neither, and the runner mints its own id as before.
    expect(clientCall({ authorization: "Bearer x" })).toEqual({ callId: null, passed: {} });
    // Anything malformed is left out rather than passed on.
    expect(clientCall({ [CALL_ID_HEADER]: "a b\nc", [VIA_HEADER]: "something" })).toEqual({ callId: null, passed: {} });
    expect(clientCall({ [CALL_ID_HEADER]: ["x".repeat(10), "y".repeat(10)] })).toEqual({ callId: null, passed: {} });
  });
});
