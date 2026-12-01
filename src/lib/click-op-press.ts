/**
 * A click op's press lines (AFK-10220, the design's *A line per press*):
 * afk's code words each line from the press itself, never from the
 * driver's words. A browser tool's own answer says what Playwright ran,
 * locator and all (`page.getByRole('button', { name: 'Save' }).click()`),
 * so the verb is the tool's and the name of what was pressed is the page's,
 * read from that code. The driver's `element` text is its own description,
 * so it is never shown.
 */

/** The browser tools whose call can change something: each is a press, with a line and a still. */
export const PRESS_TOOLS: ReadonlySet<string> = new Set([
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_select_option",
  "browser_press_key",
  "browser_navigate",
  "browser_navigate_back",
  "browser_drag",
  "browser_drop",
  "browser_handle_dialog",
]);

/** The browser tool a call names, without its server's prefix: `browser_click`. */
export function browserTool(toolName: string): string {
  return toolName.replace(/^mcp__playwright__/, "");
}

/** Whether a call is a press a click op records. */
export function isPress(toolName: string): boolean {
  return toolName.startsWith("mcp__playwright__") && PRESS_TOOLS.has(browserTool(toolName));
}

/** The text of a tool's answer, whatever shape the engine hands it in. */
export function answerText(response: unknown): string {
  if (typeof response === "string") return response;
  if (Array.isArray(response)) return response.map(answerText).join("\n");
  if (response && typeof response === "object") {
    const r = response as { text?: unknown; content?: unknown };
    if (typeof r.text === "string") return r.text;
    if (r.content !== undefined) return answerText(r.content);
  }
  return "";
}

/** A quoted JavaScript string's text: Playwright's code quotes with ' and escapes inside. */
const QUOTED = String.raw`'((?:[^'\\]|\\.)*)'`;

function unquote(s: string): string {
  return s.replace(/\\(.)/g, "$1");
}

/** What Playwright's code names the element by: an accessible name, a label, a placeholder, a text or a title. */
function named(code: string): string | null {
  const byName = new RegExp(String.raw`getByRole\(${QUOTED},\s*\{[^}]*name:\s*${QUOTED}`).exec(code);
  if (byName) return unquote(byName[2]);
  for (const how of ["getByLabel", "getByPlaceholder", "getByText", "getByTitle", "getByAltText"]) {
    const m = new RegExp(String.raw`${how}\(${QUOTED}`).exec(code);
    if (m) return unquote(m[1]);
  }
  // A selector the page matched: a role and its accessible name, a label or a text (`locator('role=button[name="Save"]')`).
  const located = new RegExp(String.raw`locator\(${QUOTED}`).exec(code);
  if (located) {
    const selector = unquote(located[1]);
    const by = /^(?:internal:)?(?:role=\w+\[name=|label=|text=|attr=\[aria-label=)"([^"]+)"/.exec(selector);
    if (by) return by[1];
  }
  const role = new RegExp(String.raw`getByRole\(${QUOTED}`).exec(code);
  return role ? `a ${unquote(role[1])}` : null;
}

/** The lines of Playwright code a tool's answer carries, past its fence. */
function ranCode(text: string): string {
  const fenced = /```js\n([\s\S]*?)```/.exec(text);
  return fenced ? fenced[1] : text;
}

const cap = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A URL as a line names it: its host and path, never its query. */
function where(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return raw;
  }
}

/**
 * The line a press shows: the verb its tool is, and the name of what it
 * pressed as the page gave it. Null for a call that isn't a press.
 */
export function pressLine(toolName: string, input: Record<string, unknown>, response: unknown): string | null {
  if (!isPress(toolName)) return null;
  const tool = browserTool(toolName);
  const code = ranCode(answerText(response));
  const what = named(code);
  switch (tool) {
    case "browser_click":
      return cap(`Pressed ${what ?? "an element"}`);
    case "browser_type": {
      const filled = new RegExp(String.raw`\.(?:fill|pressSequentially|type)\(${QUOTED}`).exec(code);
      return cap(filled ? `Typed ${unquote(filled[1])} in ${what ?? "a field"}` : `Typed in ${what ?? "a field"}`);
    }
    case "browser_fill_form": {
      const names = [...code.matchAll(new RegExp(String.raw`getBy\w+\(${QUOTED}(?:,\s*\{[^}]*name:\s*${QUOTED})?`, "g"))].map((m) => unquote(m[2] ?? m[1]));
      return cap(names.length ? `Filled in ${names.join(", ")}` : "Filled in a form");
    }
    case "browser_select_option": {
      const chosen = new RegExp(String.raw`selectOption\(\[?${QUOTED}`).exec(code);
      return cap(chosen ? `Set ${what ?? "a list"} to ${unquote(chosen[1])}` : `Chose in ${what ?? "a list"}`);
    }
    case "browser_press_key": {
      const key = new RegExp(String.raw`keyboard\.press\(${QUOTED}`).exec(code);
      return cap(key ? `Pressed the ${unquote(key[1])} key` : "Pressed a key");
    }
    case "browser_navigate": {
      const to = new RegExp(String.raw`goto\(${QUOTED}`).exec(code);
      const url = to ? unquote(to[1]) : typeof input.url === "string" ? input.url : "";
      return cap(`Opened ${where(url)}`);
    }
    case "browser_navigate_back":
      return "Went back a page";
    case "browser_drag":
    case "browser_drop":
      return cap(`Dragged ${what ?? "an element"}`);
    case "browser_handle_dialog":
      return input.accept === false ? "Dismissed a dialog" : "Accepted a dialog";
  }
  return null;
}
