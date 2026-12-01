import { describe, expect, it } from "vitest";
import { convertCanvas, isCanvasFolder } from "./design-import";

/**
 * A Claude Design canvas brought into afk's shape (AFK-849): each artboard a
 * standalone page, the canvas's stickies its notes, uploaded assets stored as
 * files, and whatever could not be brought over named.
 */

const artboard = (body: string, props = '{"$preview":{"width":880,"height":520}}') => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>A board</title>
<script src="./support.js"></script>
</head>
<body>
<x-dc>
<helmet>
<link href="https://fonts.googleapis.com/css2?family=Geist&display=swap" rel="stylesheet">
<style>body{margin:0}</style>
</helmet>
${body}
</x-dc>
<script type="text/x-dc" data-dc-script data-props='${props}'>
class Component extends DCLogic {
  renderVals() { return { accent: this.props.accent ?? '#666' }; }
}
</script>
</body>
</html>
`;

const canvas = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 3,
    title: "Accounts",
    boards: {
      "Main.dc.html": { x: 0, y: 0, w: 880, h: 700, title: "Settings", expand: "fill" },
      "Phone.dc.html": { x: 960, y: 0, w: 390, h: 844 },
    },
    order: ["Main.dc.html", "Phone.dc.html"],
    notes: {
      title: { x: 0, y: -300, text: "The screens", kind: "title1" },
      n1: { x: 0, y: 900, w: 380, fill: "purple", text: "Row 1 is the accounts list." },
      arrow: { x: 0, y: 0, kind: "arrow", text: "" },
    },
    ...extra,
  });

const files = (entries: Record<string, string | Buffer>) =>
  new Map(Object.entries(entries).map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(v)]));

describe("convertCanvas", () => {
  it("turns each artboard into a standalone page and the canvas into a manifest", () => {
    const folder = files({
      "project/canvas.json": canvas(),
      "project/Main.dc.html": artboard(`<h1 style="color: {{accent}}">Settings</h1>`, `{"accent":{"editor":"color","default":"#cba6f7"},"$preview":{"width":880,"height":700}}`),
      "project/Phone.dc.html": artboard(`<p>Inbox</p>`),
    });
    expect(isCanvasFolder(folder)).toBe(true);
    const out = convertCanvas(folder);
    expect(out).toMatchObject({ boards: 2, notes: 1, unresolved: [] });
    expect(JSON.parse(out.files.get("design.json")!.toString())).toEqual({
      title: "Accounts",
      boards: [
        { file: "Main.html", title: "Settings", frame: "desk", w: 880, h: 700 },
        { file: "Phone.html", title: "Phone", frame: "phone", w: 390, h: 844 },
      ],
      notes: [{ text: "Row 1 is the accounts list." }],
    });
    const main = out.files.get("Main.html")!.toString();
    expect(main).not.toMatch(/support\.js|<x-dc>|<\/x-dc>|<helmet>|text\/x-dc|DCLogic/);
    expect(main).toMatch(/<style>body\{margin:0\}<\/style>\s*<\/head>/);
    expect(main).toContain("fonts.googleapis.com");
    expect(main).toContain(`<h1 style="color: #cba6f7">Settings</h1>`);
    expect([...out.files.keys()].sort()).toEqual(["Main.html", "Phone.html", "design.json"]);
  });

  it("names a hole with no default, and a construct only the canvas's runtime expands", () => {
    const out = convertCanvas(
      files({
        "project/canvas.json": canvas(),
        "project/Main.dc.html": artboard(`<p>{{ who.name }}</p><sc-for each="rows"><b>x</b></sc-for>`),
        "project/Phone.dc.html": artboard(`<p>{{ title }}</p>`, `{"title":{"default":"Inbox"}}`),
      }),
    );
    expect(out.files.get("Phone.html")!.toString()).toContain("<p>Inbox</p>");
    expect(out.files.get("Main.html")!.toString()).toContain("<p></p>");
    expect(out.unresolved.join("\n")).toMatch(/Main\.html: \{\{ who\.name \}\} has no default/);
    expect(out.unresolved.join("\n")).toMatch(/Main\.html: uses <sc-for>/);
  });

  it("stores an uploaded asset the session saved, and names one it did not", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const out = convertCanvas(
      files({
        "project/canvas.json": canvas(),
        "project/Main.dc.html": artboard(`<img src="/_blob/abc123"><img src="/_blob/gone99">`),
        "project/Phone.dc.html": artboard(`<p>x</p>`),
        "project/theme.css": `body{background:url(/_blob/abc123)}`,
        "_blob/abc123.png": png,
        "SKILL.md": "not the canvas's",
      }),
    );
    expect(out.files.get("Main.html")!.toString()).toContain(`<img src="assets/abc123.png">`);
    expect(out.files.get("Main.html")!.toString()).toContain(`/_blob/gone99`);
    expect(out.files.get("theme.css")!.toString()).toBe("body{background:url(assets/abc123.png)}");
    expect(out.files.get("assets/abc123.png")).toEqual(png);
    expect(out.files.has("SKILL.md")).toBe(false);
    expect(out.unresolved.join("\n")).toMatch(/\/_blob\/gone99: the folder has no _blob\/gone99/);
  });

  it("reads an older canvas's index, which lists artboards and annotations", () => {
    const out = convertCanvas(
      files({
        "project/canvas.json": JSON.stringify({
          title: "Cookie bar",
          artboards: [
            { file: "Main.dc.html", x: 0, y: 0, w: 1440, h: 900, title: "Desktop" },
            { file: "Mobile.dc.html", x: 1560, y: 0, w: 390, h: 844 },
          ],
          annotations: [{ id: "n1", x: 0, y: -150, w: 460, text: "The bar in place." }],
        }),
        "project/Main.dc.html": artboard(`<img src="./logo.png">`),
        "project/Mobile.dc.html": artboard(`<p>x</p>`),
        "project/logo.png": Buffer.from([1, 2]),
      }),
    );
    expect(JSON.parse(out.files.get("design.json")!.toString())).toEqual({
      title: "Cookie bar",
      boards: [
        { file: "Main.html", title: "Desktop", frame: "desk", w: 1440, h: 900 },
        { file: "Mobile.html", title: "Mobile", frame: "phone", w: 390, h: 844 },
      ],
      notes: [{ text: "The bar in place." }],
    });
    expect(out.files.get("logo.png")).toEqual(Buffer.from([1, 2]));
  });

  it("leaves out an artboard the folder lacks, and refuses a canvas with none", () => {
    const out = convertCanvas(files({ "project/canvas.json": canvas(), "project/Main.dc.html": artboard("<p>x</p>") }));
    expect(out.boards).toBe(1);
    expect(out.unresolved.join("\n")).toMatch(/Phone\.dc\.html: named in project\/canvas\.json but the folder lacks/);
    expect(() => convertCanvas(files({ "project/canvas.json": canvas() }))).toThrow(/none of the artboards/);
    expect(() => convertCanvas(files({ "project/canvas.json": "{" }))).toThrow(/not JSON/);
  });
});
