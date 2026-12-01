// @vitest-environment jsdom
//
// The drawer's honesty about a refused connection (AFK-1200): the side port
// refuses an upgrade with a bare 403, which a browser sees only as a socket
// that closed without opening. Once the ticket minted, a few of those in a
// row are a standing refusal, and the drawer says so rather than reading
// "reconnecting" for ever, while it goes on retrying underneath.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TerminalView from "./TerminalView";
import { expectAccessible } from "./test-a11y";

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
/** The terminal the view made, with what it was given. */
let made: FakeTerminal | null = null;

class FakeTerminal {
  cols = 80;
  rows = 24;
  element: HTMLElement | null = null;
  focus = vi.fn();
  lines: string[] = [];
  buffer = {
    active: {
      getLine: (y: number) =>
        this.lines[y] === undefined
          ? undefined
          : { translateToString: (_trim: boolean, from: number, to: number) => this.lines[y].slice(from, to) },
    },
  };
  addons: unknown[] = [];
  constructor(public options: { linkHandler?: LinkHandler }) {
    made = this;
  }
  loadAddon(addon: unknown) {
    this.addons.push(addon);
  }
  open(parent: HTMLElement) {
    this.element = document.createElement("div");
    this.element.className = "xterm";
    const screen = document.createElement("div");
    screen.className = "xterm-screen";
    this.element.appendChild(screen);
    // xterm's own mousedown focuses its textarea, which on a phone raises
    // the keyboard: the tap tests read whether this was reached.
    this.element.addEventListener("mousedown", () => this.focus());
    parent.appendChild(this.element);
  }
  dispose() {}
  /** What the screen holds since the last reset, as the replay test reads it. */
  drawn = "";
  write(data: Uint8Array | string) {
    this.drawn += typeof data === "string" ? data : Buffer.from(data).toString("utf8");
  }
  reset() {
    this.drawn = "";
  }
  scrollToBottom() {}
  paste() {}
  onData() {
    return { dispose() {} };
  }
}

interface LinkHandler {
  activate: (event: MouseEvent, uri: string, range: Range) => void;
  hover?: (event: MouseEvent, uri: string, range: Range) => void;
  leave?: (event: MouseEvent, uri: string, range: Range) => void;
  allowNonHttpProtocols?: boolean;
}
type Range = { start: { x: number; y: number }; end: { x: number; y: number } };

class FakeWebLinks {
  constructor(
    public handler: (event: MouseEvent, uri: string) => void,
    public options: {
      hover: (event: MouseEvent, uri: string, range: Range) => void;
      leave: (event: MouseEvent, uri: string) => void;
      urlRegex?: RegExp;
    },
  ) {}
}

vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class { onContextLoss() {} dispose() {} } }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: FakeWebLinks }));

/** Every socket the view dialled, each driven by the test. */
let sockets: FakeSocket[] = [];

class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  binaryType = "";
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  /** The server said yes. */
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** The server said no, or went away: the browser sees only this. */
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const REFUSED = "afk is refusing the terminal's connection — the server's log shows why";

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  made = null;
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("fetch", async () => Response.json({ ticket: "t", port: 2352 }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mount() {
  const onProblem = vi.fn();
  const onConnection = vi.fn();
  render(
    <TerminalView
      shellId="shell-1"
      hidden={false}
      frozen={false}
      onConnection={onConnection}
      onProblem={onProblem}
      onExited={() => {}}
      onGone={() => {}}
    />,
  );
  return { onProblem, onConnection };
}

/** Let the view mint its next ticket and dial, then return that socket. */
async function nextSocket(): Promise<FakeSocket> {
  const before = sockets.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(sockets.length).toBe(before + 1);
  return sockets[sockets.length - 1];
}

describe("a connection the side port keeps refusing", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    mount();
    (await nextSocket()).open();
    await expectAccessible(document.body, "TerminalView");
  });

  it("says so after three closes that never opened, and keeps retrying", async () => {
    const { onProblem, onConnection } = mount();
    (await nextSocket()).drop();
    (await nextSocket()).drop();
    expect(onProblem).not.toHaveBeenCalledWith(REFUSED);
    (await nextSocket()).drop();
    expect(onProblem).toHaveBeenLastCalledWith(REFUSED);
    expect(onConnection).toHaveBeenLastCalledWith("reconnecting");
    // Still trying, and an open clears the problem.
    (await nextSocket()).open();
    expect(onProblem).toHaveBeenLastCalledWith(null);
    expect(onConnection).toHaveBeenLastCalledWith("connected");
  });

  it("is not a socket that opened and then dropped, which is the ordinary case", async () => {
    const { onProblem } = mount();
    for (let i = 0; i < 4; i++) {
      const ws = await nextSocket();
      ws.open();
      ws.drop();
    }
    expect(onProblem).not.toHaveBeenCalledWith(REFUSED);
  });

  it("counts afresh after an open", async () => {
    const { onProblem } = mount();
    (await nextSocket()).drop();
    (await nextSocket()).drop();
    const ws = await nextSocket();
    ws.open();
    ws.drop();
    (await nextSocket()).drop();
    (await nextSocket()).drop();
    expect(onProblem).not.toHaveBeenCalledWith(REFUSED);
  });
});

// A reconnect's replay (AFK-6417): the server sends the whole scrollback it
// kept on every attach, so the view clears what it drew before writing it.
describe("a dropped connection that comes back", () => {
  const SCROLLBACK = "$ ls\r\nREADME.md\r\n$ az login --use-device-code";
  /** Bytes as the socket hands them over, in this realm's ArrayBuffer. */
  const bytes = (text: string) => {
    const out = new ArrayBuffer(Buffer.byteLength(text));
    new Uint8Array(out).set(Buffer.from(text));
    return out;
  };
  const replay = (ws: FakeSocket) => {
    ws.onmessage?.({ data: bytes(SCROLLBACK) });
    ws.onmessage?.({ data: JSON.stringify({ type: "replayed" }) });
  };

  it("clears the screen before it writes the replay, so each line shows once (4)", async () => {
    mount();
    const first = await nextSocket();
    first.open();
    replay(first);
    expect(made?.drawn).toBe(SCROLLBACK);
    first.drop();
    const second = await nextSocket();
    second.open();
    replay(second);
    expect(made?.drawn).toBe(SCROLLBACK);
    expect(made?.drawn.split("az login").length).toBe(2);
  });

  it("keeps what the live stream writes after the replay", async () => {
    mount();
    const ws = await nextSocket();
    ws.open();
    replay(ws);
    ws.onmessage?.({ data: bytes("\r\nTo sign in…") });
    expect(made?.drawn).toBe(`${SCROLLBACK}\r\nTo sign in…`);
  });
});

// Links in a terminal's output (AFK-6419): a URL, or a link a program marks
// itself (OSC 8), opens in a tab of its own on ⌘-click on a Mac and
// Ctrl-click elsewhere, or on a tap on the phone.
describe("a link in the output", () => {
  const URL_ = "https://microsoft.com/devicelogin";
  const range: Range = { start: { x: 1, y: 1 }, end: { x: URL_.length, y: 1 } };
  let opened: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    opened = vi.fn();
    vi.stubGlobal("open", opened);
  });

  async function mounted() {
    mount();
    (await nextSocket()).open();
    const terminal = made!;
    const links = terminal.addons.find((a): a is FakeWebLinks => a instanceof FakeWebLinks)!;
    return { terminal, links, handler: terminal.options.linkHandler! };
  }

  function onMac(mac: boolean) {
    vi.stubGlobal("navigator", { ...navigator, platform: mac ? "MacIntel" : "Linux x86_64", userAgent: "" });
  }

  function click(keys: Partial<MouseEventInit> = {}) {
    return new MouseEvent("mouseup", keys);
  }

  it("finds web addresses by the add-on's own pattern, which matches http(s) alone (1, 4)", async () => {
    const { links } = await mounted();
    expect(links.options.urlRegex).toBeUndefined();
  });

  it("reads Ctrl-click off a Mac, at the link the pointer is over (1)", async () => {
    onMac(false);
    const { links } = await mounted();
    act(() => links.options.hover(new MouseEvent("mousemove", { clientX: 40, clientY: 5 }), URL_, range));
    expect(screen.getByText("Ctrl-click to open in a new tab")).toBeTruthy();
    // A web address is its own text, so no second line.
    expect(screen.queryByText(URL_)).toBeNull();
    const anchor = screen.getByTestId("link-hint-anchor");
    expect(anchor.style.left).toBe("40px");
    await expectAccessible(document.body, "TerminalView with a link's tooltip");
    act(() => links.options.leave(new MouseEvent("mouseleave"), URL_));
    expect(screen.queryByTestId("link-hint-anchor")).toBeNull();
  });

  it("reads ⌘-click on a Mac (1)", async () => {
    onMac(true);
    const { links } = await mounted();
    act(() => links.options.hover(new MouseEvent("mousemove"), URL_, range));
    expect(screen.getByText("⌘-click to open in a new tab")).toBeTruthy();
  });

  it("opens on ⌘-click on a Mac, with no opener and no referrer, and not on a plain click (2)", async () => {
    onMac(true);
    const { links } = await mounted();
    links.handler(click(), URL_);
    links.handler(click({ ctrlKey: true }), URL_);
    expect(opened).not.toHaveBeenCalled();
    links.handler(click({ metaKey: true }), URL_);
    expect(opened).toHaveBeenCalledExactlyOnceWith(URL_, "_blank", "noopener,noreferrer");
  });

  it("opens on Ctrl-click elsewhere (2)", async () => {
    onMac(false);
    const { links } = await mounted();
    links.handler(click({ metaKey: true }), URL_);
    expect(opened).not.toHaveBeenCalled();
    links.handler(click({ ctrlKey: true }), URL_);
    expect(opened).toHaveBeenCalledExactlyOnceWith(URL_, "_blank", "noopener,noreferrer");
  });

  it("takes OSC 8 links itself, so xterm's confirm never shows, and only http(s) ones (3, 4)", async () => {
    onMac(false);
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const { handler } = await mounted();
    expect(handler.allowNonHttpProtocols).toBeFalsy();
    handler.activate(click({ ctrlKey: true }), URL_, range);
    expect(opened).toHaveBeenCalledExactlyOnceWith(URL_, "_blank", "noopener,noreferrer");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("puts an OSC 8 link's address under the hint where its text reads otherwise (3)", async () => {
    onMac(false);
    const { terminal, handler } = await mounted();
    terminal.lines = ["see the pull request now"];
    const words = { start: { x: 5, y: 1 }, end: { x: 20, y: 1 } };
    const address = "https://github.com/example/repo/pull/1";
    act(() => handler.hover!(new MouseEvent("mousemove"), address, words));
    expect(screen.getByText("Ctrl-click to open in a new tab")).toBeTruthy();
    expect(screen.getByText(address)).toBeTruthy();
    act(() => handler.leave!(new MouseEvent("mouseleave"), address, words));
    // Where its text is the address, it says it once.
    terminal.lines = [address];
    act(() =>
      handler.hover!(new MouseEvent("mousemove"), address, { start: { x: 1, y: 1 }, end: { x: address.length, y: 1 } }),
    );
    expect(screen.getByText("Ctrl-click to open in a new tab")).toBeTruthy();
    expect(screen.queryByText(address)).toBeNull();
  });

  it("opens nothing of any other scheme, however it is clicked (4)", async () => {
    onMac(false);
    const { links, handler } = await mounted();
    for (const uri of ["javascript:alert(1)", "file:///etc/passwd", "ssh://host", "not a url"]) {
      links.handler(click({ ctrlKey: true }), uri);
      handler.activate(click({ ctrlKey: true }), uri, range);
    }
    expect(opened).not.toHaveBeenCalled();
  });

  /** A finger down and up at one point on the view, as a phone sends it. */
  function tap(at: { x: number; y: number }, to = at) {
    const host = document.querySelector("[data-shell] > div")!;
    fireEvent.touchStart(host, { touches: [{ clientX: at.x, clientY: at.y }] });
    const end = new TouchEvent("touchend", {
      bubbles: true,
      cancelable: true,
      changedTouches: [{ clientX: to.x, clientY: to.y } as Touch],
    });
    host.dispatchEvent(end);
    return end;
  }

  it("opens on a tap on the phone, and leaves the keyboard as it was (5)", async () => {
    const { terminal, links } = await mounted();
    // xterm answers a mouse move over a link with the link's hover.
    terminal.element!.addEventListener("mousemove", (e) => links.options.hover(e, URL_, range));
    const end = tap({ x: 30, y: 8 });
    expect(opened).toHaveBeenCalledExactlyOnceWith(URL_, "_blank", "noopener,noreferrer");
    // The tap stops here: no click follows it to xterm, which would focus.
    expect(end.defaultPrevented).toBe(true);
    expect(terminal.focus).not.toHaveBeenCalled();
    // And a finger shows no tooltip.
    expect(screen.queryByTestId("link-hint-anchor")).toBeNull();
  });

  it("does what it always did on a tap off a link, or a drag (5)", async () => {
    const { terminal, links } = await mounted();
    expect(tap({ x: 30, y: 8 }).defaultPrevented).toBe(false);
    terminal.element!.addEventListener("mousemove", (e) => links.options.hover(e, URL_, range));
    expect(tap({ x: 30, y: 8 }, { x: 30, y: 80 }).defaultPrevented).toBe(false);
    expect(opened).not.toHaveBeenCalled();
  });
});
