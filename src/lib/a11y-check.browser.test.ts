import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WIDTHS, readPages, type PagesRead } from "./a11y-check";
import { readPagesApart } from "./a11y-reader";
import { stillsBrowsers } from "./design-render";

/**
 * The accessibility check in a real browser (AFK-2045): axe's WCAG rules,
 * the 44pt controls below `lg` and the 320pt overflow, read off a page served
 * here, and nothing but reads leaving the browser. Runs where a browser afk
 * may launch is installed, and is skipped where none is, as in the lander's
 * container.
 */

const browser = stillsBrowsers()[0];

const PAGE = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Fixture</title></head>
<body><main>
  <h1>Fixture</h1>
  <p style="color:#ccc;background:#fff">Faint words</p>
  <button style="width:24px;height:24px;padding:0">X</button>
  <p>Read <a href="/x">the inline link</a> in a sentence.</p>
  <div style="width:600px">Too wide</div>
</main>
<script>
  fetch("/api/todos", { method: "POST" }).catch(() => {});
  fetch("/api/inbox/seen").catch(() => {});
  fetch("/api/overview").catch(() => {});
</script>
</body></html>`;

/**
 * A page that draws its control only once a slow read answers (AFK-2195), as
 * Overview draws its bands from `/api/overview`, beside a hook that re-polls
 * every second, as `useDetail` does with the live channel shut: the page
 * settles once each URL has answered once, never on a quiet network.
 */
const SLOW = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Slow</title></head>
<body><main>
  <h1>Slow</h1>
  <div id="band"></div>
</main>
<script>
  setInterval(() => fetch("/api/poll").catch(() => {}), 1000);
  fetch("/api/poll").catch(() => {});
  fetch("/api/slow").then(() => {
    document.getElementById("band").innerHTML = '<button style="width:24px;height:24px;padding:0">Y</button>';
  });
</script>
</body></html>`;

/**
 * A page that hydrates slowly (AFK-2239): after its load event it works the
 * main thread for 2 s in short tasks, as React's scheduler hydrates on a slow
 * CPU, and only from the last of them asks for its data, as `useDetail`'s
 * subscribe effect does. The network is quiet the whole while, so a read that
 * judged by the network alone would settle before the page had asked.
 */
const HYDRATING = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Hydrating</title></head>
<body><main>
  <h1>Hydrating</h1>
  <div id="band"></div>
</main>
<script>
  addEventListener("load", () => {
    const until = performance.now() + 2000;
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      const slice = performance.now() + 20;
      while (performance.now() < slice) {}
      if (performance.now() < until) return void channel.port2.postMessage(null);
      fetch("/api/hydrated").then(() => {
        document.getElementById("band").innerHTML = '<button style="width:24px;height:24px;padding:0">Z</button>';
      });
    };
    channel.port2.postMessage(null);
  });
</script>
</body></html>`;

/**
 * A small link three ways (AFK-2454): wrapped alone in a span within a line
 * of words, as a Roadmap row's sub-line wraps each ref; as the only text of a
 * flex item; and alone on its line beside a paragraph of words. The last two
 * are controls of their own. Ahead of them, an inline block three ways
 * (AFK-2603): a link in a line of words, as a ref pill sits in a sentence, a
 * button in the same line, and the link alone in its block. Only the first is
 * exempt: they come first so the sample says which were counted.
 */
const LINES = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Lines</title></head>
<body><main style="font-size:16px;line-height:19px">
  <h1>Lines</h1>
  <p>Stalled on <a href="/e" style="display:inline-block">AFK-5</a> and 3 more.</p>
  <p>Stalled on <button style="display:inline-block;padding:0">AFK-6</button> and 3 more.</p>
  <div><a href="/f" style="display:inline-block">AFK-7</a></div>
  <div><span><span><a href="/a">AFK-1</a></span></span><span> · working on <span><a href="/b">AFK-2</a></span></span></div>
  <div style="display:flex;gap:8px"><span><a href="/c">AFK-3</a></span><span>a word beside it</span></div>
  <div><span><a href="/d">AFK-4</a></span><p>Some words below it</p></div>
</main></body></html>`;

/**
 * What isn't a target (AFK-2089): base UI's native input behind a select or a
 * checkbox, 1×1, `aria-hidden` and clipped (`visuallyHiddenInput`); the same
 * input clipped but not hidden from a screen reader; a button in an `inert`
 * subtree; and a button inside an `aria-hidden` one. Only the 24px button
 * beside them is a control.
 */
const HIDDEN_INPUT = "position:absolute;clip-path:inset(50%);overflow:hidden;white-space:nowrap;border:0;padding:0;width:1px;height:1px;margin:-1px";
const HIDDEN = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Hidden</title></head>
<body><main style="position:relative">
  <h1>Hidden</h1>
  <button style="width:24px;height:24px;padding:0">Y</button>
  <input aria-hidden="true" tabindex="-1" value="open" style="${HIDDEN_INPUT}">
  <input tabindex="-1" type="checkbox" style="${HIDDEN_INPUT}">
  <div inert><button style="width:24px;height:24px;padding:0">Inert</button></div>
  <div aria-hidden="true"><button tabindex="-1" style="width:24px;height:24px;padding:0">Hidden</button></div>
</main></body></html>`;

/**
 * A clip's seek bar and a row of choices drawn as roles on bare boxes
 * (AFK-2442), as `Scrubber` and `Segmented` draw them: a 28px slider and a
 * 32px radio, each under the floor, and a 44pt radio that meets it.
 */
const ROLES = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Roles</title></head>
<body><main>
  <h1>Roles</h1>
  <div role="slider" tabindex="0" aria-label="Seek" aria-valuemin="0" aria-valuemax="10" aria-valuenow="0" style="width:200px;height:28px"></div>
  <div role="radiogroup" aria-label="Mode" style="display:flex">
    <span role="radio" tabindex="0" aria-checked="true" style="display:block;width:80px;height:32px">Small</span>
    <span role="radio" tabindex="-1" aria-checked="false" style="display:block;width:80px;height:44px">Big</span>
  </div>
</main></body></html>`;

/**
 * A page whose list scrolls in a box of its own (AFK-2511), as Backlog's
 * does, inside a shell that clips (`overflow: hidden`, as afk's does, which
 * is what keeps axe from judging what the box has scrolled out of view),
 * under a sticky head, with a 12px button and a line of dim words on a row
 * far below the first screen; and a board that scrolls sideways, as
 * Activity's does at desk, with a column wholly off to the right whose own
 * list holds another of each below its fold. Every other button is 30px, and
 * the rows the head passes over break no rule a person meets.
 */
const ROW = (i: number) => `<li style="height:40px;display:flex;gap:8px;align-items:center"><span>Row ${i}</span><button style="width:30px;height:30px;padding:0">${i}</button></li>`;
const ROWS = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ROW(from + i)).join("");
const LONG = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Long</title></head>
<body style="margin:0"><main style="height:100vh;overflow:hidden;display:flex;flex-direction:column">
  <h1>Long</h1>
  <div id="list" tabindex="0" style="height:300px;overflow-y:auto">
    <div style="position:sticky;top:0;height:40px;background:#fff"><button style="width:100%;height:40px">Sort the list</button></div>
    <ul style="margin:0;padding:0;list-style:none">
      ${ROWS(0, 50)}
      <li style="height:40px;display:flex;gap:8px;align-items:center"><span>Deep row</span><button style="width:30px;height:30px;padding:0">E</button><button style="width:12px;height:12px;padding:0;margin-left:-6px">D</button></li>
      <li style="height:40px"><p style="margin:0;color:#ccc;background:#fff">Dim words deep down</p></li>
      ${ROWS(50, 60)}
    </ul>
  </div>
  <div id="board" tabindex="0" style="display:flex;gap:16px;overflow-x:auto;width:100%">
    <div style="flex:0 0 2000px">The board's first column</div>
    <div id="far" tabindex="0" style="flex:0 0 300px;height:200px;overflow-y:auto">
      <ul style="margin:0;padding:0;list-style:none">
        ${ROWS(60, 80)}
        <li style="height:40px;display:flex;gap:8px;align-items:center"><span>Far row</span><button style="width:30px;height:30px;padding:0">G</button><button style="width:12px;height:12px;padding:0;margin-left:-6px">F</button></li>
        <li style="height:40px"><p style="margin:0;color:#ccc;background:#fff">Dim words far off</p></li>
      </ul>
    </div>
  </div>
</main></body></html>`;

/**
 * Rows whose link is stretched over the whole row (AFK-2533), as Todos',
 * Activity's, Explorations' and Releases at All draw them: `absolute
 * inset-0` inside a row with a 1px border, painting nothing, over the row's
 * words in a box beneath it. axe-core returns a line under such a link as
 * incomplete (`bgOverlap`). One row of dim words is on screen and one is
 * about 2,000px down a list in a box of its own. A third line of dim words is
 * under an overlay with a ground of its own, which paints, so nothing under
 * it is judged. A 12px button over its row's link, beside a 30px one, holds
 * `target-size` to what main's read finds there.
 */
const LINKED = (i: number, words: string, color = "#333") =>
  `<li style="position:relative;height:40px;border:1px solid #ddd;border-radius:8px;margin:0 0 4px"><a href="/t/${i}" aria-label="Todo ${i}" style="position:absolute;inset:0;border-radius:8px"></a><div style="pointer-events:none"><p style="margin:0;color:${color}">${words}</p></div></li>`;
const STRETCHED = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Stretched</title></head>
<body style="margin:0;background:#fff"><main style="height:100vh;overflow:hidden;display:flex;flex-direction:column">
  <h1>Stretched</h1>
  <ul style="margin:0;padding:0;list-style:none">
    ${LINKED(0, "Dim words under a link on screen", "#ccc")}
    <li style="position:relative;height:40px;display:flex;gap:8px;align-items:center;border:1px solid #ddd;margin:0 0 4px"><a href="/t/b" aria-label="Todo b" style="position:absolute;inset:0"></a><span>A row with a small button</span><button style="position:relative;width:30px;height:30px;padding:0">B</button><button style="position:relative;width:12px;height:12px;padding:0;margin-left:-6px">C</button></li>
    <li style="position:relative;height:40px;border:1px solid #ddd;margin:0 0 4px"><div style="position:absolute;inset:0;background:rgba(255,255,255,0.5)"></div><div><p style="margin:0;color:#ccc">Dim words under a ground of their own</p></div></li>
  </ul>
  <div id="list" tabindex="0" style="height:300px;overflow-y:auto">
    <ul style="margin:0;padding:0;list-style:none">
      ${Array.from({ length: 50 }, (_, i) => LINKED(i + 1, `Row ${i + 1}`)).join("")}
      ${LINKED(99, "Dim words under a link deep down", "#ccc")}
      ${Array.from({ length: 10 }, (_, i) => LINKED(i + 51, `Row ${i + 51}`)).join("")}
    </ul>
  </div>
</main></body></html>`;

/**
 * A paged list (AFK-2572), as Todos' Closed list pages afk's closed todos: a
 * box of its own, filling the page below its head as the board's list does,
 * holding the first page of rows, each with a dim line under its stretched
 * link, and a foot that asks for the next page each time it comes into view,
 * as `LoadMoreRow` does, until there is none. The tall viewport brings the
 * foot into view. Two pages, since a walk draws a later page after it has
 * measured the box, so it loads one page past each it has drawn.
 */
const PAGE_ROWS = 20;
const PAGES = 2;
const PAGED = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Paged</title></head>
<body style="margin:0;background:#fff"><main style="height:100vh;overflow:hidden;display:flex;flex-direction:column">
  <h1>Paged</h1>
  <div id="list" tabindex="0" style="flex:1;min-height:0;overflow-y:auto">
    <ul id="rows" style="margin:0;padding:0;list-style:none"></ul>
    <div id="foot" style="height:40px;color:#333">Loading…</div>
  </div>
</main>
<script>
  const row = (i) => '<li style="position:relative;height:40px;border:1px solid #ddd;margin:0 0 4px"><a href="/t/' + i + '" aria-label="Todo ' + i + '" style="position:absolute;inset:0"></a><div style="pointer-events:none"><p style="margin:0;color:#ccc">Closed todo ' + i + '</p></div></li>';
  let next = null;
  let loading = false;
  const draw = (page) => {
    document.getElementById("rows").insertAdjacentHTML("beforeend", page.rows.map(row).join(""));
    next = page.next;
    if (next === null) document.getElementById("foot").remove();
  };
  const more = () => {
    if (loading || next === null) return;
    loading = true;
    fetch("/api/paged?half=closed&cursor=" + next).then((r) => r.json()).then((page) => {
      draw(page);
      loading = false;
      if (next !== null) { seen.unobserve(foot); seen.observe(foot); }
    });
  };
  const foot = document.getElementById("foot");
  const seen = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) more(); });
  fetch("/api/paged?half=closed").then((r) => r.json()).then((page) => { draw(page); if (next !== null) seen.observe(foot); });
</script>
</body></html>`;

/** The page of rows a cursor names, the first where it names none, and the next page's cursor. */
function pagedRows(url: URL): string {
  const page = Number(url.searchParams.get("cursor") ?? 1);
  const rows = Array.from({ length: PAGE_ROWS }, (_, i) => (page - 1) * PAGE_ROWS + i + 1);
  return JSON.stringify({ rows, next: page < PAGES ? page + 1 : null });
}

/**
 * Choices whose words don't fit their share (AFK-8423): a row of equal
 * shares, as `Segmented` drew one, whose long word runs out of its choice
 * into the next, and the same choices on a track that wraps, each never
 * narrower than its word, as it draws them now. Beside them, a button whose
 * count is read only by a screen reader (`sr-only`, clipped to nothing), and
 * one whose label is truncated to an ellipsis. Only the overrunning choice is
 * named, and the page is never wider than 320.
 */
const SR_ONLY = "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0";
const CHOICE = "min-height:44px;padding:0 8px;font:16px/1.2 sans-serif";
const WORDS = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Words</title></head>
<body style="margin:0"><main style="width:280px;padding:0 8px">
  <h1>Words</h1>
  <div role="group" aria-label="Equal shares" style="display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);width:240px">
    <button style="${CHOICE}">Short</button><button style="${CHOICE}">Unbreakableword</button><button style="${CHOICE}">Last</button>
  </div>
  <div role="group" aria-label="Wrapping" style="display:flex;flex-wrap:wrap;width:240px">
    <button style="${CHOICE};flex:1 1 44px">Short</button><button style="${CHOICE};flex:1 1 44px">Unbreakableword</button><button style="${CHOICE};flex:1 1 44px">Last</button>
  </div>
  <button style="${CHOICE};width:120px;position:relative">Context<span style="${SR_ONLY}">14 parts in the context view</span></button>
  <button style="${CHOICE};width:120px"><span style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">A title far too long to fit</span></button>
</main></body></html>`;

/**
 * A row of controls cut off by the box around it (AFK-4956), as the clip
 * player's frame cut off Full screen: a 200px frame that hides its overflow
 * holds a row of four 70px buttons that doesn't wrap, so the third shows 60px
 * and the fourth none, and the page is never wider. Beside it, the same row in
 * a frame that hides its overflow around a box that scrolls sideways, whose
 * last buttons a person scrolls to, a whole button in a frame of its own, a
 * link past the end of a line truncated to an ellipsis, and one on the
 * fourth line of a box clamped to two. Then a frame that moves a layer
 * into view, as a C4 view's does (`data-pans`), with a button in the layer
 * past the frame's side and one of the frame's own set past it; and a box
 * held to a height with a button past its foot, beside the same box opening
 * while focus is inside, as the clamp rule asks, with a link past its foot.
 * The first row's third and fourth buttons are named, the frame's own button
 * and the button past the held box's foot, and nothing else.
 */
const BUTTON = "flex:none;width:70px;height:44px;padding:0";
const CUT = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Cut</title></head>
<body style="margin:0"><main style="width:280px;padding:0 8px">
  <h1>Cut</h1>
  <div style="width:200px;overflow:hidden"><div style="display:flex">
    <button style="${BUTTON}">One</button><button style="${BUTTON}">Two</button><button style="${BUTTON}">Half</button><button style="${BUTTON}">Gone</button>
  </div></div>
  <div style="width:200px;overflow:hidden"><div tabindex="0" style="display:flex;overflow-x:auto">
    <button style="${BUTTON}">Five</button><button style="${BUTTON}">Six</button><button style="${BUTTON}">Seven</button><button style="${BUTTON}">Eight</button>
  </div></div>
  <div style="width:200px;overflow:clip"><button style="${BUTTON}">Whole</button></div>
  <p style="width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">A line of words far too long for its box, then <a href="/t">a link</a></p>
  <p style="width:200px;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2">Words on the first line, words on the second line, words on the third line, and <a href="/c">a clamped link</a> on the fourth.</p>
  <div style="position:relative;width:200px;height:100px;overflow:hidden">
    <div data-pans="" style="position:absolute;top:0;left:0;width:400px;transform:translate(-20px, 0)"><button style="${BUTTON};margin-left:250px">Part</button></div>
    <button style="${BUTTON};position:absolute;top:50px;left:160px">Frame's</button>
  </div>
  <div style="width:200px;max-height:60px;overflow:hidden"><p style="margin:0;height:50px">Words</p><button style="${BUTTON}">Held</button></div>
  <div class="has-[:focus-visible]:max-h-none" style="width:200px;max-height:60px;overflow:hidden"><p style="margin:0;height:50px">Words</p><a href="/o" style="display:block;height:44px">Opens</a></div>
</main></body></html>`;

/**
 * Controls past a box that hides overflow but doesn't hold them (AFK-9001),
 * as Explorations' drill-in draws its buttons in flow inside a `fixed inset-0`
 * layer, under boxes outside it: a 100px box around a fixed layer whose
 * button sits 150px in, and one around an absolute layer held by a box
 * outside it; beside them the same fixed layer under a box whose
 * `will-change: transform` holds it, so that box cuts its button, and a link
 * in an inline span that hides overflow, which clips nothing. Only the held
 * layer's button is named.
 */
const ESCAPES = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Escapes</title></head>
<body style="margin:0"><main style="width:280px;padding:0 8px">
  <h1>Escapes</h1>
  <div style="width:100px;height:100px;overflow:hidden">
    <div style="position:fixed;top:0;left:0;width:280px"><button style="${BUTTON};margin-left:150px">Fixed</button></div>
  </div>
  <div style="position:relative;width:280px;height:100px">
    <div style="width:100px;height:100px;overflow:hidden">
      <div style="position:absolute;top:0;left:0;width:280px"><button style="${BUTTON};margin-left:150px">Loose</button></div>
    </div>
  </div>
  <div style="width:100px;height:100px;overflow:hidden;will-change:transform">
    <div style="position:fixed;top:0;left:0;width:280px"><button style="${BUTTON};margin-left:150px">Held</button></div>
  </div>
  <p><span style="overflow:hidden">Read <a href="/i">the inline link</a> here.</span></p>
</main></body></html>`;

/**
 * A page's own column that scrolls sideways (AFK-8387): a column drawn only
 * to scroll down, padded 16px, holds a row whose box ends 12px past its
 * content edge but inside its client edge, which Chrome scrolls by the end
 * padding, and a line of words that never wraps; the page is never wider.
 * Beside them, in the column, a code block in a box drawn to scroll sideways
 * on its own, as a `ScrollRegion` is, and a leaf drawn `fixed` past the
 * column's edge, which the column doesn't hold. Then a column whose content
 * fits. The row and the line are named, and nothing else.
 */
const COLUMN = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Column</title></head>
<body style="margin:0"><main style="width:280px;padding:0 8px">
  <h1>Column</h1>
  <div style="width:240px;height:200px;padding:16px;box-sizing:border-box;overflow-y:auto">
    <div style="width:220px">Row</div>
    <p style="white-space:nowrap">Words on one line that never wrap at all</p>
    <pre data-scroll-region="" tabindex="0" aria-label="Code" style="overflow-x:auto;margin:0">const line = "a line of code far too long for the box";</pre>
    <div style="position:fixed;left:250px;top:0;width:60px">Fixed</div>
  </div>
  <div style="width:240px;height:100px;padding:16px;box-sizing:border-box;overflow-y:auto"><p style="margin:0">Words that wrap inside the column.</p></div>
</main></body></html>`;

/**
 * A page that never goes idle (AFK-9834): once loaded it works the main
 * thread in 100 ms tasks, each posting the next through a `MessageChannel`
 * as it starts, so one is always queued: its network is quiet and its
 * frames come, but no idle period ever does.
 */
const BUSY = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Busy</title></head>
<body><main><h1>Busy</h1></main>
<script>
  addEventListener("load", () => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port2.postMessage(null);
      const until = performance.now() + 100;
      while (performance.now() < until) {}
    };
    channel.port2.postMessage(null);
  });
</script>
</body></html>`;

/** A page whose read never answers, which stands unsettled. */
const STUCK = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Stuck</title></head>
<body><main><h1>Stuck</h1></main>
<script>fetch("/api/never").catch(() => {});</script>
</body></html>`;

/**
 * A list kept in the URL that falls back to another (AFK-2722), as Todos'
 * Icebox lands on Open once it is empty: once its rows answer, a link to the
 * empty list draws the full one, with a 24px button on it, and replaces its
 * URL with the list it drew.
 */
const LISTS = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Lists</title></head>
<body><main><h1>Lists</h1><div id="rows"></div></main>
<script>
  fetch("/api/lists").then((r) => r.json()).then((lists) => {
    const asked = new URLSearchParams(location.search).get("list") ?? "full";
    const drawn = lists[asked].length ? asked : "full";
    if (drawn !== asked) history.replaceState(null, "", location.pathname);
    document.getElementById("rows").innerHTML = lists[drawn].map((r) => '<button style="width:24px;height:24px;padding:0">' + r + "</button>").join("");
  });
</script>
</body></html>`;

let server: Server;
let origin = "";
const seen: string[] = [];
/** How many of `/hang`'s requests were still open as each new one came in. */
const hanging = { open: 0, atEach: [] as number[] };

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const html = { "/": PAGE, "/slow": SLOW, "/hydrating": HYDRATING, "/lines": LINES, "/long": LONG, "/stretched": STRETCHED, "/paged": PAGED, "/stuck": STUCK, "/busy": BUSY, "/hidden": HIDDEN, "/roles": ROLES, "/words": WORDS, "/cut": CUT, "/escapes": ESCAPES, "/column": COLUMN }[req.url ?? ""] ?? (req.url?.startsWith("/lists") ? LISTS : undefined);
    if (req.url === "/api/lists") return void res.end(JSON.stringify({ full: ["A"], empty: [] }));
    res.setHeader("content-type", html ? "text/html" : "application/json");
    if (req.url === "/hang") {
      hanging.atEach.push(hanging.open++);
      return void res.on("close", () => hanging.open--);
    }
    if (req.url === "/api/never") return;
    const url = new URL(req.url ?? "/", "http://fixture");
    if (url.pathname === "/api/paged") return void res.end(pagedRows(url));
    if (req.url === "/api/slow") return void setTimeout(() => res.end("{}"), 4_000);
    res.end(html ?? "{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server?.closeAllConnections();
  server?.close();
});

describe.skipIf(!browser)("the accessibility check in a browser", () => {
  it("reads contrast, 44pt controls below lg and overflow at 320, and sends only reads", async () => {
    const { findings, unsettled } = await readPages(origin, ["/"], browser!);
    expect(unsettled).toEqual([]);
    const at = (rule: string) => findings.filter((f) => f.rule === rule).map((f) => f.width);

    expect(at("color-contrast")).toEqual([1280, 390]);
    // The button is under 44pt below lg; the link within a sentence is exempt.
    // The tablet width reads it and no axe rule (AFK-2351).
    expect(at("target-44")).toEqual([768, 390, 320]);
    const small = findings.find((f) => f.rule === "target-44")!;
    expect(small.sample).toEqual([expect.stringMatching(/^button "X" 24×24$/)]);
    expect(at("overflow-320")).toEqual([320]);

    expect(seen.filter((s) => s.startsWith("GET /api/overview")).length).toBeGreaterThan(0);
    expect(seen.filter((s) => s.includes("/api/inbox/seen") || s.startsWith("POST"))).toEqual([]);
  }, 120_000);

  it("reads two pages at once, and keeps what it found in the pages' order (AFK-2573)", async () => {
    // The slow page answers 4 s late, so the page beside it is read while it waits.
    const { findings, unsettled } = await readPages(origin, ["/slow", "/", "/lines"], browser!);
    expect(unsettled).toEqual([]);
    const pages = findings.map((f) => f.page).filter((p, i, all) => all.indexOf(p) === i);
    expect(pages).toEqual(["/slow", "/", "/lines"]);
    const first = findings.findIndex((f) => f.page === "/");
    expect(findings.slice(first).every((f) => f.page !== "/slow")).toBe(true);
    expect(findings.filter((f) => f.page === "/slow" && f.rule === "target-44").map((f) => f.width)).toEqual([768, 390, 320]);
  }, 180_000);

  it("waits for a slow read before it reads, though the page keeps polling (AFK-2195)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/slow"], browser!);
    expect(unsettled).toEqual([]);
    const small = findings.filter((f) => f.rule === "target-44");
    expect(small.map((f) => f.width)).toEqual([768, 390, 320]);
    expect(small[0].sample).toEqual([expect.stringMatching(/^button "Y" 24×24$/)]);
  }, 120_000);

  it("waits for a page that asks for its data only once it has hydrated (AFK-2239)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/hydrating"], browser!);
    expect(unsettled).toEqual([]);
    const small = findings.filter((f) => f.rule === "target-44");
    expect(small.map((f) => f.width)).toEqual([768, 390, 320]);
    expect(small[0].sample).toEqual([expect.stringMatching(/^button "Z" 24×24$/)]);
  }, 120_000);

  it("exempts a link in a line of words however it is wrapped or drawn, and counts one alone in its flex item or line (AFK-2454)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/lines"], browser!);
    expect(unsettled).toEqual([]);
    const small = findings.filter((f) => f.rule === "target-44");
    expect(small.map((f) => f.width)).toEqual([768, 390, 320]);
    // The inline-block button and the inline-block link alone, then AFK-3 and
    // AFK-4; never the inline-block link in a line of words (AFK-2603).
    expect(small[0].nodes).toBe(4);
    expect(small[0].sample).toEqual([
      expect.stringMatching(/^button "AFK-6" \d+×\d+$/),
      expect.stringMatching(/^a "AFK-7" \d+×\d+$/),
      expect.stringMatching(/^a "AFK-3" \d+×\d+$/),
    ]);
  }, 120_000);

  it("counts no hidden native input, nor a control hidden from a screen reader or inert, as a target (AFK-2089)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/hidden"], browser!);
    expect(unsettled).toEqual([]);
    const small = findings.filter((f) => f.rule === "target-44");
    expect(small.map((f) => f.width)).toEqual([768, 390, 320]);
    expect(small[0].nodes).toBe(1);
    expect(small[0].sample).toEqual([expect.stringMatching(/^button "Y" 24×24$/)]);
  }, 120_000);

  it("counts a slider and a radio drawn as roles on bare boxes (AFK-2442)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/roles"], browser!);
    expect(unsettled).toEqual([]);
    const small = findings.filter((f) => f.rule === "target-44");
    expect(small.map((f) => f.width)).toEqual([768, 390, 320]);
    expect(small[0].nodes).toBe(2);
    expect(small[0].sample).toEqual([expect.stringMatching(/^div "Seek" \d+×28$/), expect.stringMatching(/^span "Small" 80×32$/)]);
  }, 120_000);

  it("names a control whose words reach past its sides, and not one whose words wrap, are clipped away or truncated (AFK-8423)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/words"], browser!);
    expect(unsettled).toEqual([]);
    const over = findings.filter((f) => f.rule === "overflow-320");
    // Read at lg's and md's narrowest widths as at 320 (AFK-9678).
    expect(over.map((f) => f.width)).toEqual([1024, 768, 320]);
    for (const f of over) {
      expect(f.nodes, `at ${f.width}`).toBe(1);
      expect(f.sample, `at ${f.width}`).toEqual([expect.stringMatching(/^button "Unbreakableword" by \d+$/)]);
    }
  }, 120_000);

  it("names a control cut off by a box around it that hides overflow, and not one whole in it or in a box that scrolls (AFK-4956)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/cut"], browser!);
    expect(unsettled).toEqual([]);
    const over = findings.filter((f) => f.rule === "overflow-320");
    // Read at lg's and md's narrowest widths as at 320 (AFK-9678).
    expect(over.map((f) => f.width)).toEqual([1024, 768, 320]);
    for (const f of over) {
      expect(f.nodes, `at ${f.width}`).toBe(4);
      expect(f.sample, `at ${f.width}`).toEqual(['button "Half" cut off by 10', 'button "Gone" cut off by 80', `button "Frame's" cut off by 30`]);
    }
  }, 120_000);

  it("names a control cut off only by a box on its chain of containing blocks, and none past an inline box (AFK-9001)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/escapes"], browser!);
    expect(unsettled).toEqual([]);
    const over = findings.filter((f) => f.rule === "overflow-320");
    // Read at lg's and md's narrowest widths as at 320 (AFK-9678).
    expect(over.map((f) => f.width)).toEqual([1024, 768, 320]);
    for (const f of over) {
      expect(f.nodes, `at ${f.width}`).toBe(1);
      expect(f.sample, `at ${f.width}`).toEqual(['button "Held" cut off by 120']);
    }
  }, 120_000);

  it("names what a column drawn only to scroll down holds past its side, and not what a box drawn to scroll sideways holds (AFK-8387)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/column"], browser!);
    expect(unsettled).toEqual([]);
    const over = findings.filter((f) => f.rule === "overflow-320");
    // Read at lg's and md's narrowest widths as at 320 (AFK-9678).
    expect(over.map((f) => f.width)).toEqual([1024, 768, 320]);
    for (const f of over) {
      expect(f.nodes, `at ${f.width}`).toBe(2);
      expect(f.sample, `at ${f.width}`).toEqual(['div "Row" past its column by 12', expect.stringMatching(/^p "Words on one line that never wrap at all" past its column by \d+$/)]);
    }
  }, 120_000);

  it("judges target size and contrast below the first screen, in a box of its own and off to the side (AFK-2511)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/long"], browser!);
    expect(unsettled).toEqual([]);
    for (const width of [1280, 390]) {
      const size = findings.find((f) => f.rule === "target-size" && f.width === width);
      // The two 12px buttons, each once, and none of the rows the sticky head passed over.
      expect(size?.nodes, `target-size at ${width}`).toBe(2);
      const contrast = findings.find((f) => f.rule === "color-contrast" && f.width === width);
      expect(contrast?.nodes, `color-contrast at ${width}`).toBe(2);
    }
  }, 120_000);

  it("judges contrast under a row's stretched link, on screen and below it, and nothing under what paints (AFK-2533)", async () => {
    const { findings, unsettled } = await readPages(origin, ["/stretched"], browser!);
    expect(unsettled).toEqual([]);
    for (const width of [1280, 390]) {
      // The two lines under a link, each once, and not the one under a ground of its own.
      const contrast = findings.find((f) => f.rule === "color-contrast" && f.width === width);
      expect(contrast?.sample, `color-contrast at ${width}`).toEqual(["main > ul > li:nth-child(1) > div > p", "li:nth-child(51) > div > p"]);
      // Read with the links in place, as main's read finds it: the 12px button.
      const size = findings.find((f) => f.rule === "target-size" && f.width === width);
      expect(size?.sample, `target-size at ${width}`).toEqual(["button:nth-child(4)"]);
    }
  }, 120_000);

  it("reads a paged list's first page only, and holds the page after it (AFK-2572)", async () => {
    const asked = () => seen.filter((s) => s.startsWith("GET /api/paged") && s.includes("cursor=")).length;
    const before = asked();
    const { findings, unsettled } = await readPages(origin, ["/paged"], browser!);
    expect(unsettled).toEqual([]);
    for (const width of [1280, 390]) {
      // Every dim line on the first page, and none from a page after it.
      const contrast = findings.find((f) => f.rule === "color-contrast" && f.width === width);
      expect(contrast?.nodes, `color-contrast at ${width}`).toBe(PAGE_ROWS);
    }
    // The bound, the first page: no later page left the browser, though the foot came into view.
    expect(asked() - before).toBe(0);

    // Without the bound, the same read loads every page, at each width it walks.
    const unbounded = await readPages(origin, ["/paged"], browser!, { laterPages: true });
    expect(unbounded.unsettled).toEqual([]);
    // Its rows draw as the walk goes, so how many of them it judges is a race.
    expect(asked() - before).toBeGreaterThanOrEqual(2 * (PAGES - 1));
  }, 120_000);

  it("records a place whose scrolling ran out of time as partial in the rules it walks (AFK-2511)", async () => {
    const { unsettled } = await readPages(origin, ["/long"], browser!, { scrollMs: 0 });
    expect(unsettled).toEqual([
      { page: "/long", width: 1280, rules: ["target-size", "color-contrast"] },
      { page: "/long", width: 390, rules: ["target-size", "color-contrast"] },
    ]);
  }, 120_000);

  it("names a list that drew another in its place not drawn, with why, and keeps nothing found there (AFK-2722)", async () => {
    const { findings, unsettled, undrawn } = await readPages(origin, ["/lists?list=empty", "/lists?list=full"], browser!);
    expect(unsettled).toEqual([]);
    expect(undrawn).toEqual([expect.objectContaining({ page: "/lists?list=empty", why: "drew /lists in its place" })]);
    expect(findings.filter((f) => f.page === "/lists?list=empty")).toEqual([]);
    // The list it drew there is read where it is asked for, and its button found.
    expect(findings.filter((f) => f.page === "/lists?list=full" && f.rule === "target-44").map((f) => f.width)).toEqual([768, 390, 320]);
  }, 120_000);

  it("starts no place once a leg's budget is spent, and reads one already begun to its own cap (AFK-2750)", async () => {
    // Nothing starts with no budget, and every place is left, in order.
    const none = await readPages(origin, ["/", { page: "/lines", width: 390 }], browser!, { walkMs: 0 });
    expect(none).toEqual({ findings: [], unsettled: [], undrawn: [], failed: [], left: [...WIDTHS.map((w) => ({ page: "/", width: w.width })), { page: "/lines", width: 390 }] });
    // The slow page answers 4 s late: the budget runs out while its first width waits, which still settles.
    const { unsettled, left, findings } = await readPages(origin, ["/slow"], browser!, { walkMs: 1_000 });
    expect(unsettled).toEqual([]);
    expect(findings.every((f) => f.width === 1280)).toBe(true);
    expect(left).toEqual([1024, 768, 390, 320].map((width) => ({ page: "/slow", width })));
  }, 120_000);

  it("names a place whose read passed its time failed, with why, and reads on (AFK-2750)", async () => {
    // The page itself never answers, so its load never fires.
    const { failed, findings } = await readPages(origin, [{ page: "/hang", width: 320, tries: 1 }, { page: "/slow", width: 320 }], browser!);
    expect(failed.map(({ waiting, ...p }) => p)).toEqual([{ page: "/hang", width: 320, tries: 1, failed: "reading /hang at 320 took longer than 30s" }]);
    // The page itself is what it still waited on (AFK-6723).
    expect(failed[0].waiting?.map((w) => w.url)).toEqual(["/hang"]);
    expect(failed[0].waiting![0].ms).toBeGreaterThan(25_000);
    expect(findings.filter((f) => f.page === "/slow").map((f) => f.rule)).toContain("target-44");
  }, 120_000);

  it("closes a place's page once its read passes its time, so none is left loading as the walk moves on (AFK-9229)", async () => {
    hanging.atEach.length = 0;
    // Each width of the page whose load never fires, in turn in one tab.
    const { failed } = await readPages(origin, [{ page: "/hang", width: 390 }, { page: "/hang", width: 320 }], browser!, { pageMs: 3_000 });
    expect(failed.map((p) => p.failed)).toEqual(["reading /hang at 390 took longer than 3s", "reading /hang at 320 took longer than 3s"]);
    // The first width's request was dropped before the second's went out: its page was closed, not left loading.
    expect(hanging.atEach).toEqual([0, 0]);
  }, 60_000);

  it("reads in a process of its own, through the checkout's reader script, as the clock does (AFK-9229)", async () => {
    const { findings, unsettled } = await readPagesApart<PagesRead>(origin, [{ page: "/", width: 320 }], browser!, { log: () => {}, stopMs: 60_000 });
    expect(unsettled).toEqual([]);
    expect(findings.map((f) => f.rule)).toEqual(expect.arrayContaining(["target-44", "overflow-320"]));
  }, 60_000);

  it("records a page that never goes idle unsettled at the cap, though its network is quiet (AFK-9834)", async () => {
    const { unsettled } = await readPages(origin, [{ page: "/busy", width: 1024 }], browser!, { capMs: 1_500 });
    expect(unsettled).toEqual([{ page: "/busy", width: 1024 }]);
  }, 60_000);

  it("reads a page still waiting at the cap, and records it unsettled with the request it waited on (AFK-6723)", async () => {
    const { unsettled } = await readPages(origin, ["/stuck"], browser!, { capMs: 1_500 });
    expect(unsettled.map(({ waiting, ...p }) => p)).toEqual([
      { page: "/stuck", width: 1280 },
      { page: "/stuck", width: 1024 },
      { page: "/stuck", width: 768 },
      { page: "/stuck", width: 390 },
      { page: "/stuck", width: 320 },
    ]);
    // Named by its path on the page's own origin, having waited most of the cap.
    for (const p of unsettled) {
      expect(p.waiting?.map((w) => w.url)).toEqual(["/api/never"]);
      expect(p.waiting![0].ms).toBeGreaterThan(500);
      expect(p.waiting![0].ms).toBeLessThan(15_000);
    }
  }, 120_000);
});
