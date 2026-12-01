import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { channelFromPath } from "./pty-server";
import {
  closeScreen,
  inputCommand,
  installedChromeMajor,
  isTargetId,
  listScreens,
  noteBrowserCall,
  registerScreen,
  screenConfig,
  takeControl,
  verbFor,
} from "./screens";
import { hostOf, keyPress } from "./screens-client";
import { Transcript } from "./transcript";

describe("a session's screen", () => {
  afterEach(() => closeScreen("s-1"));

  it("gives Chrome its debugging port, and a headed Chrome's user agent where its version is known", () => {
    expect(screenConfig(9555)).toEqual({ browser: { launchOptions: { args: ["--remote-debugging-port=9555"] } } });
    expect(screenConfig(9555, 154)).toEqual({
      browser: {
        launchOptions: { args: ["--remote-debugging-port=9555"] },
        contextOptions: {
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36 afk-session",
        },
      },
    });
    expect(installedChromeMajor("/no/such/Info.plist")).toBeNull();
  });

  it("adds the port and the agent to a base config, keeping what it already says (AFK-622)", () => {
    const base = {
      browser: {
        isolated: true,
        initPage: ["/driving/pace.cjs"],
        launchOptions: { ignoreDefaultArgs: ["--mute-audio"], args: ["--lang=en-GB"] },
        contextOptions: { locale: "en-GB" },
      },
    };
    expect(screenConfig(9555, 154, base)).toEqual({
      browser: {
        isolated: true,
        initPage: ["/driving/pace.cjs"],
        launchOptions: { ignoreDefaultArgs: ["--mute-audio"], args: ["--lang=en-GB", "--remote-debugging-port=9555"] },
        contextOptions: {
          locale: "en-GB",
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36 afk-session",
        },
      },
    });
    expect(base.browser.launchOptions.args).toEqual(["--lang=en-GB"]);
  });

  it("lists the browser's real pages once Chrome answers, and none before", async () => {
    const targets = [
      { id: "AAAA1111BBBB2222CCCC3333DDDD4444", type: "page", url: "https://github.com/login", title: "Sign in" },
      { id: "EEEE1111BBBB2222CCCC3333DDDD4444", type: "browser_ui", url: "chrome://omnibox-popup.top-chrome/" },
      { id: "FFFF1111BBBB2222CCCC3333DDDD4444", type: "page", url: "chrome://newtab/" },
      { id: "9999", type: "service_worker", url: "https://github.com/sw.js" },
    ];
    const server = createServer((_req, res) => res.end(JSON.stringify(targets)));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      registerScreen("s-1", port);
      noteBrowserCall("s-1", "mcp__playwright__browser_click", new Date("2026-10-08T12:00:00Z"));
      expect(await listScreens("s-1")).toEqual([
        {
          id: "browser",
          kind: "browser",
          pages: [{ id: "AAAA1111BBBB2222CCCC3333DDDD4444", url: "https://github.com/login", title: "Sign in" }],
          lastAction: { verb: "clicked", at: "2026-10-08T12:00:00.000Z" },
          control: false,
          waiting: false,
        },
      ]);
      takeControl("s-1");
      expect((await listScreens("s-1"))[0].control).toBe(true);
    } finally {
      server.close();
    }
    // The port closes with Chrome: no screen, rather than an error.
    expect(await listScreens("s-1")).toEqual([]);
    expect(await listScreens("no-such-session")).toEqual([]);
  });

  it("names the session's last act in the strip's words", () => {
    expect(verbFor("mcp__playwright__browser_navigate")).toBe("opened");
    expect(verbFor("mcp__playwright__browser_fill_form")).toBe("typed");
    expect(verbFor("mcp__playwright__browser_snapshot")).toBe("read");
    expect(verbFor("mcp__playwright__browser_take_screenshot")).toBe("read");
  });

  it("lets only a target id into a CDP path", () => {
    expect(isTargetId("92D985E9CE2CB84FFAB679A5877BA1CA")).toBe(true);
    expect(isTargetId("../browser")).toBe(false);
    expect(isTargetId("")).toBe(false);
  });
});

describe("a viewer's input", () => {
  it("becomes CDP mouse, wheel, key and text events", () => {
    expect(inputCommand({ t: "mouse", type: "mousePressed", x: 10, y: 20, button: "left", clickCount: 1 })).toEqual({
      method: "Input.dispatchMouseEvent",
      params: { type: "mousePressed", x: 10, y: 20, button: "left", clickCount: 1, modifiers: 0 },
    });
    expect(inputCommand({ t: "wheel", x: 1, y: 2, dx: 0, dy: 120 })).toEqual({
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseWheel", x: 1, y: 2, deltaX: 0, deltaY: 120 },
    });
    expect(inputCommand({ t: "text", text: "hunter2" })).toEqual({ method: "Input.insertText", params: { text: "hunter2" } });
    expect(inputCommand({ t: "key", type: "keyDown", key: "Enter", code: "Enter", text: "\r", keyCode: 13 })).toEqual({
      method: "Input.dispatchKeyEvent",
      params: { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 0 },
    });
  });

  it("refuses anything that is not one of those", () => {
    expect(inputCommand({ t: "mouse", type: "mousePressed", x: "1", y: 2 })).toBeNull();
    expect(inputCommand({ t: "eval", expression: "alert(1)" })).toBeNull();
    expect(inputCommand({ t: "key", type: "char", key: "a" })).toBeNull();
    expect(inputCommand("nope")).toBeNull();
  });

  it("types a letter as text, submits on Enter, and sends a shortcut as a bare key", () => {
    expect(keyPress("a", "KeyA", 0)?.[0]).toMatchObject({ type: "keyDown", key: "a", text: "a", keyCode: 65 });
    expect(keyPress("Enter", "Enter", 0)?.[0]).toMatchObject({ type: "keyDown", text: "\r", keyCode: 13 });
    expect(keyPress("Tab", undefined, 0)?.[0]).toMatchObject({ type: "rawKeyDown", key: "Tab", keyCode: 9 });
    expect(keyPress("a", "KeyA", 4)?.[0]).toMatchObject({ type: "rawKeyDown", key: "a" });
    expect(keyPress("a", "KeyA", 4)?.[0]).not.toHaveProperty("text");
    expect(keyPress("Shift", "ShiftLeft", 8)).toBeNull();
  });

  it("names a page by its host", () => {
    expect(hostOf("https://dashboard.stripe.com/login")).toBe("dashboard.stripe.com");
    expect(hostOf("http://127.0.0.1:5180/payments")).toBe("127.0.0.1:5180");
    expect(hostOf("data:text/html,<h1>hi</h1>")).toBe("data");
  });
});

describe("the screen channel", () => {
  it("routes a page of a session's browser, locally and through Serve", () => {
    expect(channelFromPath("/screen/s-1/ABC?t=x&w=360")).toEqual({ kind: "screen", sessionId: "s-1", targetId: "ABC" });
    expect(channelFromPath("/screen/s-1")).toBeNull();
  });
});

describe("the transcript", () => {
  it("says when the user takes and hands back control, and when the session waits", () => {
    const t = new Transcript();
    const at = "2026-10-08T12:00:00Z";
    t.apply({ seq: 1, sessionId: "s", type: "screen_control", payload: { held: true }, createdAt: at } as never);
    t.apply({ seq: 2, sessionId: "s", type: "screen_waiting", payload: {}, createdAt: at } as never);
    t.apply({ seq: 3, sessionId: "s", type: "screen_control", payload: { held: false }, createdAt: at } as never);
    expect(t.items.map((i) => (i as { text?: string }).text)).toEqual([
      "you took control of the screens · browser and simulator calls wait until you hand back",
      "waiting while you have control of the screens",
      "you handed the screens back",
    ]);
  });
});
