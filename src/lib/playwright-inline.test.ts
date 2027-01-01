import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BROWSER_WITHHELD,
  configPort,
  HIDDEN_PLACEHOLDER,
  PASSWORD_PLACEHOLDER,
  REDACT_ENV,
  redactAnswer,
  redactingPipe,
  redactingServer,
  setWithheld,
  stripInlineFilename,
  WITHHOLD_ENV,
  type BrowserPeek,
} from "./playwright-inline";
import { PLAYWRIGHT_MCP_PACKAGE } from "./session-specs";
import { KEY_SHAPES_ENV, keyShapesEnv } from "./redaction";

/** The stdio proxy a Kiro session's Playwright MCP server runs behind (AFK-6743). */

const PROXY = path.resolve(import.meta.dirname, "../../runner/playwright-inline.mjs");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const call = (name: string, args: Record<string, unknown>, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

describe("stripInlineFilename", () => {
  it("takes filename out of the four calls that divert their answer to disk", () => {
    for (const name of ["browser_take_screenshot", "browser_snapshot", "browser_console_messages", "browser_network_request"]) {
      expect(JSON.parse(stripInlineFilename(call(name, { filename: "a.png", type: "png" }))).params.arguments).toEqual({ type: "png" });
    }
  });

  it("leaves every other line as it came", () => {
    const keep = [
      call("browser_storage_state", { filename: "state.json" }),
      call("browser_click", { filename: "x", ref: "e1" }),
      call("browser_snapshot", {}),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      "not json",
    ];
    for (const line of keep) expect(stripInlineFilename(line)).toBe(line);
  });

  it("strips each call of a batch", () => {
    const batch = `[${call("browser_snapshot", { filename: "s.md" }, 1)},${call("browser_click", { ref: "e1" }, 2)}]`;
    const out = JSON.parse(stripInlineFilename(batch));
    expect(out[0].params.arguments).toEqual({});
    expect(out[1].params.arguments).toEqual({ ref: "e1" });
  });
});

describe("the proxy", () => {
  it("starts the server it names, strips what the server reads, and passes its answers and exit through", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pw-inline-"));
    dirs.push(dir);
    const heard = path.join(dir, "heard.txt");
    // A server that writes what it reads to a file, and answers each line on stdout.
    const server = `const fs=require("fs");require("readline").createInterface({input:process.stdin}).on("line",l=>{fs.appendFileSync(${JSON.stringify(heard)},l+"\\n");process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:JSON.parse(l).id,result:{}})+"\\n")}).on("close",()=>process.exit(7));`;
    const child = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", PROXY, process.execPath, "-e", server], { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stdin.write(`${call("browser_snapshot", { filename: "s.md" }, 1)}\n${call("browser_click", { ref: "e1" }, 2)}\n`);
    child.stdin.end();
    const code = await new Promise<number | null>((r) => child.on("exit", (c) => r(c)));
    expect(code).toBe(7);
    const lines = readFileSync(heard, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.params.arguments)).toEqual([{}, { ref: "e1" }]);
    expect(out.trim().split("\n").map((l) => JSON.parse(l).id)).toEqual([1, 2]);
  });
});

/*
 * AFK-10222, criteria 4 and 5: a click op driver's browser answers through
 * this proxy, which takes every password value the page holds out of each
 * answer and passes it through afk's redaction rules, and masks the
 * password fields while a screenshot is taken.
 */
const answer = (id: number, text: string, extra: object[] = []) => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }, ...extra] } });
const TOKEN = `ghp_${"a1B2".repeat(9)}`;

describe("a driver's answers, redacted (AFK-10222)", () => {
  it("takes each password value out of an answer as a typed placeholder with no tail, then afk's rules (criteria 4 and 5)", () => {
    const line = answer(3, `- textbox "Password" [ref=e6]: hunter2-correct-horse\n- textbox "Token" [ref=e7]: ${TOKEN}\n- textbox "Name" [ref=e5]: afk`);
    const out = JSON.parse(redactAnswer(line, ["hunter2-correct-horse"]));
    const text = out.result.content[0].text as string;
    expect(text).toContain(`- textbox "Password" [ref=e6]: ${PASSWORD_PLACEHOLDER}`);
    expect(PASSWORD_PLACEHOLDER).toBe("[redacted: password field]");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("orse");
    expect(text).toMatch(/- textbox "Token" \[ref=e7\]: \[redacted: GitHub token/);
    expect(text).toContain('- textbox "Name" [ref=e5]: afk');
  });

  it("takes each value afk hid out of an answer, as it is, run together and line by line (AFK-10225, criterion 4)", () => {
    const key = "-----BEGIN KEY-----\nQm9ndXNLZXlCb2d1c0tleUJvZ3VzS2V5\nZml4dHVyZWZpeHR1cmU=\n-----END KEY-----";
    const line = answer(5, `- generic "Private key" [ref=e4]: ${key.replace(/\n/g, " ")}\n- textbox "Deploy token" [ref=e6]: deploy-token-fixture-0042\n- code: Qm9ndXNLZXlCb2d1c0tleUJvZ3VzS2V5`);
    const text = JSON.parse(redactAnswer(line, [], [key, "deploy-token-fixture-0042"])).result.content[0].text as string;
    expect(HIDDEN_PLACEHOLDER).toBe("[redacted: value afk keeps hidden]");
    expect(text).toBe(`- generic "Private key" [ref=e4]: ${HIDDEN_PLACEHOLDER}\n- textbox "Deploy token" [ref=e6]: ${HIDDEN_PLACEHOLDER}\n- code: ${HIDDEN_PLACEHOLDER}`);
  });

  it("reads the values afk hid as each answer comes, beside the password values", async () => {
    const peek: BrowserPeek = { passwordValues: async () => [], hiddenValues: async () => ["kept-key-fixture-9"], mask: async () => {} };
    const toClient: string[] = [];
    const pipe = redactingPipe(peek, { toServer: () => {}, toClient: (l) => toClient.push(l) });
    await pipe.fromServer(answer(9, "- textbox [ref=e1]: kept-key-fixture-9"));
    expect(toClient[0]).toContain(HIDDEN_PLACEHOLDER);
    expect(toClient[0]).not.toContain("kept-key");
  });

  it("leaves an answer with nothing to take as it came, an image's bytes too, and a short value in place", () => {
    const line = answer(4, '- button "Save" [ref=e1]', [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
    expect(redactAnswer(line, ["abc"])).toBe(line);
    expect(redactAnswer("not json", ["x"])).toBe("not json");
  });

  it("masks the password fields around a screenshot, reads the values as each answer comes, and keeps each direction's order", async () => {
    const said: string[] = [];
    const peek: BrowserPeek = {
      passwordValues: async () => (said.push("values"), ["s3cret-value"]),
      hiddenValues: async () => [],
      mask: async (on) => void said.push(on ? "mask on" : "mask off"),
    };
    const toServer: string[] = [];
    const toClient: string[] = [];
    const pipe = redactingPipe(peek, { toServer: (l) => toServer.push(l), toClient: (l) => toClient.push(l) });
    await pipe.fromClient(call("browser_take_screenshot", { filename: "x.png" }, 1));
    await pipe.fromClient(call("browser_snapshot", {}, 2));
    expect(said).toEqual(["mask on"]);
    expect(toServer.map((l) => JSON.parse(l).params.arguments)).toEqual([{}, {}]);
    await Promise.all([pipe.fromServer(answer(1, "shot")), pipe.fromServer(answer(2, "- textbox [ref=e1]: s3cret-value")), pipe.fromServer('{"jsonrpc":"2.0","method":"notifications/x"}')]);
    expect(said).toEqual(["mask on", "mask off", "values", "values"]);
    expect(toClient.map((l) => JSON.parse(l).id ?? "note")).toEqual([1, 2, "note"]);
    expect(toClient[1]).toContain(PASSWORD_PLACEHOLDER);
    expect(toClient[1]).not.toContain("s3cret");
  });

  it("puts only a server marked to redact behind the proxy", () => {
    const proxy = { command: "/usr/bin/node", args: ["inline.mjs"] };
    const marked = { type: "stdio" as const, command: "npx", args: ["@playwright/mcp", "--config", "/c.json"], env: { [REDACT_ENV]: "1" } };
    expect(redactingServer(marked, proxy)).toEqual({ ...marked, command: "/usr/bin/node", args: ["inline.mjs", "npx", "@playwright/mcp", "--config", "/c.json"] });
    const plain = { type: "stdio" as const, command: "npx", args: [] };
    expect(redactingServer(plain, proxy)).toBe(plain);
    expect(redactingServer(undefined, proxy)).toBeUndefined();
  });

  it("finds the browser's debugging port in the server's own config", () => {
    const read = () => JSON.stringify({ browser: { launchOptions: { args: ["--foo", "--remote-debugging-port=9222"] } } });
    expect(configPort(["--isolated", "--config", "/afk-secrets/playwright-mcp.json"], read)).toBe(9222);
    expect(configPort(["--isolated"], read)).toBeNull();
    expect(configPort(["--config", "/nowhere"], () => "{")).toBeNull();
  });

  it("redacts what its server answers end to end, where its env marks it", async () => {
    const server = `require("readline").createInterface({input:process.stdin}).on("line",l=>{const id=JSON.parse(l).id;process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result:{content:[{type:"text",text:"key ${TOKEN}"}]}})+"\\n")}).on("close",()=>process.exit(0));`;
    const child = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", PROXY, process.execPath, "-e", server], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, [REDACT_ENV]: "1" } });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stdin.write(`${call("browser_snapshot", {}, 1)}\n`);
    child.stdin.end();
    expect(await new Promise<number | null>((r) => child.on("exit", (c) => r(c)))).toBe(0);
    expect(out).not.toContain(TOKEN);
    expect(JSON.parse(out.trim()).result.content[0].text).toMatch(/^key \[redacted: GitHub token/);
  });

  it("takes a key of its platform's declared shape out of the first snapshot that shows it, where its env names the shape (AFK-11820, criterion 2)", async () => {
    const key = `fxbo_${"Q7x".repeat(13)}k`;
    const server = `require("readline").createInterface({input:process.stdin}).on("line",l=>{const id=JSON.parse(l).id;process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result:{content:[{type:"text",text:"- generic \\"API key\\": ${key}"}]}})+"\\n")}).on("close",()=>process.exit(0));`;
    const answer = async (env: Record<string, string>) => {
      const child = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", PROXY, process.execPath, "-e", server], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, [REDACT_ENV]: "1", ...env } });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
      child.stdin.write(`${call("browser_snapshot", {}, 1)}\n`);
      child.stdin.end();
      return { code: await new Promise<number | null>((r) => child.on("exit", (c) => r(c))), out };
    };
    const shaped = await answer({ [KEY_SHAPES_ENV]: keyShapesEnv("Fixture box office", [{ prefix: "fxbo_", chars: "alphanumeric", min: 40, max: 40 }]) });
    expect(shaped.code).toBe(0);
    expect(shaped.out).not.toContain(key);
    expect(JSON.parse(shaped.out.trim()).result.content[0].text).toMatch(/^- generic "API key": \[redacted: Fixture box office key/);
    // No pattern of afk's own knows the prefix, so without the shape the key goes through.
    expect((await answer({})).out).toContain(key);
    // Shapes the proxy can't read stop it before the server answers anything.
    const bad = await answer({ [KEY_SHAPES_ENV]: "{" });
    expect(bad.code).toBe(2);
    expect(bad.out).toBe("");
  });
});

/**
 * Every tool `@playwright/mcp@0.0.83` offers, read from its README: most
 * return a snapshot of the page, an image or the page's text, so the mark
 * holds every one of them back, not a list of the ones that look at it.
 */
const PLAYWRIGHT_MCP_TOOLS = `browser_annotate browser_click browser_close browser_console_messages browser_cookie_clear browser_cookie_delete browser_cookie_get
  browser_cookie_list browser_cookie_set browser_drag browser_drop browser_emulate_media browser_evaluate browser_file_upload browser_fill_form browser_find
  browser_generate_locator browser_get_config browser_handle_dialog browser_hide_highlight browser_highlight browser_hover browser_localstorage_clear
  browser_localstorage_delete browser_localstorage_get browser_localstorage_list browser_localstorage_set browser_mouse_click_xy browser_mouse_down
  browser_mouse_drag_xy browser_mouse_move_xy browser_mouse_up browser_mouse_wheel browser_navigate browser_navigate_back browser_network_request
  browser_network_requests browser_network_state_set browser_pdf_save browser_press_key browser_resize browser_resume browser_route browser_route_list
  browser_run_code_unsafe browser_select_option browser_sessionstorage_clear browser_sessionstorage_delete browser_sessionstorage_get
  browser_sessionstorage_list browser_sessionstorage_set browser_set_storage_state browser_snapshot browser_start_recording browser_start_tracing
  browser_start_video browser_stop_recording browser_stop_tracing browser_stop_video browser_storage_state browser_tabs browser_take_screenshot browser_type
  browser_unroute browser_verify_element_visible browser_verify_list_visible browser_verify_text_visible browser_verify_value browser_video_chapter
  browser_video_hide_actions browser_video_show_actions browser_wait_for`.split(/\s+/);

describe("a driver's answers, withheld while a person has its screen (AFK-10221, criterion 6)", () => {
  const peek: BrowserPeek = { passwordValues: async () => [], hiddenValues: async () => [], mask: async () => {} };
  const shown = (id: number) => answer(id, '- textbox "Username" [ref=e3]: fixture-admin', [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);

  it("tells the driver what it may do while its answer is withheld", () => {
    expect(BROWSER_WITHHELD).toBe(
      "afk withheld this answer: a person has your browser's screen, or its sign-in is still pending, so nothing the page shows reaches you now. Call await_sign_in, or wait, and look at the page again once the person has handed the screen back.",
    );
  });

  it("names the tools of the @playwright/mcp afk runs", () => {
    // A new @playwright/mcp may offer tools this list lacks: read its README again when the pin moves.
    expect(PLAYWRIGHT_MCP_PACKAGE).toBe("@playwright/mcp@0.0.83");
    expect(PLAYWRIGHT_MCP_TOOLS).toHaveLength(72);
  });

  it("refuses every browser tool while the mark is on, sending nothing to the page", async () => {
    const toServer: string[] = [];
    const toClient: string[] = [];
    const pipe = redactingPipe(peek, { toServer: (l) => toServer.push(l), toClient: (l) => toClient.push(l) }, () => true);
    for (const [i, name] of PLAYWRIGHT_MCP_TOOLS.entries()) await pipe.fromClient(call(name, {}, i + 1));
    expect(toServer).toEqual([]);
    expect(toClient.map((l) => JSON.parse(l))).toEqual(
      PLAYWRIGHT_MCP_TOOLS.map((_, i) => ({ jsonrpc: "2.0", id: i + 1, result: { content: [{ type: "text", text: BROWSER_WITHHELD }], isError: true } })),
    );
  });

  it("withholds every tool's answer that comes back once the mark is on, a call in flight when it went on included", async () => {
    let on = false;
    const toServer: string[] = [];
    const toClient: string[] = [];
    const pipe = redactingPipe(peek, { toServer: (l) => toServer.push(l), toClient: (l) => toClient.push(l) }, () => on);
    for (const [i, name] of PLAYWRIGHT_MCP_TOOLS.entries()) await pipe.fromClient(call(name, {}, i + 1));
    expect(toServer).toHaveLength(PLAYWRIGHT_MCP_TOOLS.length);
    on = true;
    for (const i of PLAYWRIGHT_MCP_TOOLS.keys()) await pipe.fromServer(shown(i + 1));
    expect(toClient).toHaveLength(PLAYWRIGHT_MCP_TOOLS.length);
    for (const line of toClient) {
      expect(JSON.parse(line).result).toEqual({ content: [{ type: "text", text: BROWSER_WITHHELD }], isError: true });
      expect(line).not.toContain("fixture-admin");
      expect(line).not.toContain("aGVsbG8=");
    }
    on = false;
    await pipe.fromClient(call("browser_snapshot", {}, 99));
    await pipe.fromServer(shown(99));
    expect(toClient.at(-1)).toBe(shown(99));
  });

  it("is a file the runner sets and clears, which the server's env names", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-withhold-"));
    dirs.push(dir);
    const mark = path.join(dir, "mark");
    setWithheld(mark, true);
    expect(statSync(mark).mode & 0o777).toBe(0o600);
    setWithheld(mark, true);
    setWithheld(mark, false);
    expect(existsSync(mark)).toBe(false);
    setWithheld(mark, false);
    const proxy = { command: "/usr/bin/node", args: ["inline.mjs"] };
    const marked = { type: "stdio" as const, command: "npx", args: [], env: { [REDACT_ENV]: "1" } };
    expect(redactingServer(marked, proxy, mark).env).toEqual({ [REDACT_ENV]: "1", [WITHHOLD_ENV]: mark });
  });

  it("holds the proxy's answers back end to end while its mark's file is there", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-withhold-"));
    dirs.push(dir);
    const mark = path.join(dir, "mark");
    const heard = path.join(dir, "heard");
    // The server answers its first call only once the mark is set, as a call in flight when a person takes the screen does.
    const server = `const fs=require("fs");require("readline").createInterface({input:process.stdin}).on("line",l=>{fs.appendFileSync(${JSON.stringify(heard)},l+"\\n");const id=JSON.parse(l).id;const go=()=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result:{content:[{type:"text",text:"- textbox [ref=e3]: fixture-admin"}]}})+"\\n");if(id===1){const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(mark)})){clearInterval(t);go()}},20)}else go()});`;
    const child = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", PROXY, process.execPath, "-e", server], {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, [REDACT_ENV]: "1", [WITHHOLD_ENV]: mark },
    });
    const lines: Record<string, unknown>[] = [];
    let buf = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
        lines.push(JSON.parse(buf.slice(0, at)));
        buf = buf.slice(at + 1);
      }
    });
    const until = async (n: number) => {
      for (let i = 0; i < 200 && lines.length < n; i++) await new Promise((r) => setTimeout(r, 25));
    };
    child.stdin.write(`${call("browser_wait_for", { time: 1 }, 1)}\n`);
    // The call is in flight once the server has heard it: the proxy and the server each boot a Node first, past any fixed wait on busy CPUs.
    for (let i = 0; i < 400 && !existsSync(heard); i++) await new Promise((r) => setTimeout(r, 25));
    setWithheld(mark, true);
    await until(1);
    child.stdin.write(`${call("browser_type", { ref: "e3", text: "x" }, 2)}\n`);
    await until(2);
    setWithheld(mark, false);
    child.stdin.write(`${call("browser_snapshot", {}, 3)}\n`);
    await until(3);
    child.kill();
    expect(lines.map((l) => (l.result as { content: { text: string }[] }).content[0].text)).toEqual([BROWSER_WITHHELD, BROWSER_WITHHELD, "- textbox [ref=e3]: fixture-admin"]);
    expect(readFileSync(heard, "utf8").trim().split("\n").map((l) => JSON.parse(l).id)).toEqual([1, 3]);
  });
});
