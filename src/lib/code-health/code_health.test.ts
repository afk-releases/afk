import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readReport, type FunctionRow, type Report } from "./report";
import { TOOL_FILES } from "./tree";

/**
 * afk's code-health script (AFK-10364) run as its pod runs it: `python3 -I`
 * from /tmp, over a list and two sides' files it writes nothing into, with
 * the vendored wheels beside it. Each language family the fixtures cover
 * shows each measure: braces with parenthesised heads (TypeScript, Java),
 * braces without (Go), indentation (Python), and keyword blocks lizard
 * doesn't nest (Ruby), whose nesting, bumps and operators read empty.
 */

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A work dir as the pod's /work: tool/, read.list and each side's files. */
function work(files: { side: "base" | "head"; path: string; text: string | Buffer }[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-health-"));
  dirs.push(dir);
  mkdirSync(path.join(dir, "tool"));
  for (const f of TOOL_FILES) copyFileSync(f, path.join(dir, "tool", path.basename(f)));
  for (const f of files) {
    const at = path.join(dir, f.side, f.path);
    mkdirSync(path.dirname(at), { recursive: true });
    writeFileSync(at, f.text);
  }
  writeFileSync(path.join(dir, "read.list"), files.map((f) => `${f.side}\0${f.path}\0`).join(""));
  return dir;
}

async function read(dir: string, ...flags: string[]): Promise<{ status: number | null; stderr: string; report: Report }> {
  const r = spawnSync("python3", ["-I", path.join(dir, "tool", "code_health.py"), path.join(dir, "read.list"), path.join(dir, "out.csv"), ...flags], { cwd: tmpdir(), encoding: "utf8" });
  const report = r.status === 0 ? await readReport(readFileSync(path.join(dir, "out.csv"), "utf8")) : { garbled: "no report" };
  if ("garbled" in report) throw new Error(`${report.garbled}: ${r.stderr}`);
  return { status: r.status, stderr: r.stderr, report };
}

const fn = (report: Report, name: string): FunctionRow => {
  const found = report.functions.find((f) => f.name === name);
  if (!found) throw new Error(`no function ${name} in ${report.functions.map((f) => f.name).join(", ")}`);
  return found;
};

const TS = `export function deep(a: number, b: boolean, c: string[]) {
  if (a > 1 && b) {
    for (const x of c) {
      if (x === "y" || x === "z" || !b) {
        while (a > 0) {
          if (a % 2) a--;
          a--;
        }
      }
    }
  }
  if (b) {
    if (a) return 1;
  }
  return 2;
}
class Foo {
  constructor(a: number, b: number, c: number, d: number, e: number, f: number) {}
  flat(a: number) { if (a) { return 1 } else if (a > 2) { return 2 } else { return 3 } }
}
`;

const JAVA = `class Deep {
  Deep(int a, int b, int c, int d, int e, int f) {}
  int deep(int a, boolean b, int[] c) {
    if (a > 1 && b) {
      for (int x : c) {
        if (x == 1 || x == 2 || !b) {
          while (a > 0) {
            if (a % 2 == 0) a--;
            a--;
          }
        }
      }
    }
    try {
      a++;
    } catch (Exception e) {
      if (b) { if (a > 3) { return 3; } }
    }
    return 2;
  }
}
`;

const GO = `package deep

func Deep(a int, b bool, c []int) int {
	if a > 1 && b {
		for _, x := range c {
			if x == 1 || x == 2 || !b {
				for a > 0 {
					if a%2 == 0 {
						a--
					}
					a--
				}
			}
		}
	}
	if b {
		if a > 3 {
			return 3
		}
	}
	return 2
}
`;

const PYTHON = `class Foo:
    def __init__(self, a, b, c, d, e, f):
        self.a = a

def deep(a, b, c):
    if a > 1 and b:
        for x in c:
            if x == "y" or x == "z" or not b:
                while a > 0:
                    a -= 1
    if b:
        if a:
            return 1
    return 2
`;

const RUBY = `def deep(a, b, c)
  if a > 1 && b
    c.each do |x|
      if x == 1 || x == 2
        return 1
      end
    end
  end
  2
end
`;

describe("afk's code-health script", () => {
  it("measures nesting, bumps, operators in a condition, returns and arguments in each language family, and leaves them empty where lizard doesn't nest", async () => {
    const { report } = await read(work([
      { side: "head", path: "deep.ts", text: TS },
      { side: "head", path: "Deep.java", text: JAVA },
      { side: "head", path: "deep.go", text: GO },
      { side: "head", path: "deep.py", text: PYTHON },
      { side: "head", path: "deep.rb", text: RUBY },
    ]));
    // Five deep: if, for, if, while, if. Two bumps: the first if, and the second. Two operators: `||` twice in one head.
    const deepTs = report.functions.find((f) => f.path === "deep.ts" && f.name === "deep")!;
    expect(deepTs).toMatchObject({ nesting: 5, bumps: 2, conditionOperators: 2, returns: 2, arguments: 3, complexity: 11, isConstructor: false });
    expect(fn(report, "constructor")).toMatchObject({ arguments: 6, isConstructor: true });
    // An else if and an else nest no deeper than their if, and make no bump.
    expect(fn(report, "flat")).toMatchObject({ nesting: 1, bumps: 0, conditionOperators: 0, returns: 3 });
    // A catch opens a chunk of its own: the loop's, then the catch's.
    expect(fn(report, "Deep::deep")).toMatchObject({ nesting: 5, bumps: 2, conditionOperators: 2, returns: 2 });
    expect(fn(report, "Deep::Deep")).toMatchObject({ arguments: 6, isConstructor: true });
    // Go's heads have no parentheses: an operator counts until the body's brace.
    expect(fn(report, "Deep")).toMatchObject({ nesting: 5, bumps: 2, conditionOperators: 2, returns: 2 });
    // Python's blocks are its indentation, and its condition ends at its colon.
    const deepPy = report.functions.find((f) => f.path === "deep.py" && f.name === "deep")!;
    expect(deepPy).toMatchObject({ nesting: 4, bumps: 2, conditionOperators: 2, returns: 2 });
    // A method's self is no argument a caller passes.
    expect(fn(report, "__init__")).toMatchObject({ isConstructor: true, arguments: 6 });
    const deepRb = report.functions.find((f) => f.path === "deep.rb")!;
    expect(deepRb).toMatchObject({ nesting: null, bumps: null, conditionOperators: null, returns: 1 });
    expect(deepRb.complexity).toBeGreaterThan(1);
    expect(report.files.map((f) => [f.path, f.language])).toEqual([
      ["deep.ts", "typescript"],
      ["Deep.java", "java"],
      ["deep.go", "go"],
      ["deep.py", "python"],
      ["deep.rb", "ruby"],
    ]);
  });

  it("reads what lizard's counter misreads in TypeScript as it is, each case met in afk's own code", async () => {
    const { report } = await read(work([{ side: "head", path: "m.ts", text: [
      // A braceless if whose body holds an arrow: the arrow's ) and ; close it.
      "export function arrows(k: string[]) {",
      "  if (k.length) return k.map((x) => x + 1).join(\",\");",
      "  if (k.length > 2) return \"b\";",
      "  if (k.length > 3) return \"c\";",
      "  return \"\";",
      "}",
      // A template's ${ } is no block, and a ternary inside it counts.
      "export function template(a: boolean, n: number) {",
      "  if (n > 1) {",
      "    return `${a ? \"y\" : \"n\"} and ${n}`;",
      "  }",
      "  if (n > 2) return \"x\";",
      "  return \"\";",
      "}",
      // A template inside a template's ${ } reads too.
      "export function nested(a: boolean, n: number) {",
      "  return `${a ? `in ${n > 1 ? \"many\" : \"one\"}` : \"none\"}`;",
      "}",
      // A promise's .catch is no catch, and two ternaries side by side don't nest.
      "export function sides(p: Promise<number>, a: boolean, b: boolean) {",
      "  p.catch(() => 0);",
      "  return run(a ? 1 : 2, b ? 3 : 4);",
      "}",
      // Two ifs' operators are counted apart, never summed.
      "export function heads(a: boolean, b: boolean, c: boolean, d: boolean) {",
      "  if (a || b) return 1;",
      "  if (c || d) return 2;",
      "  return 3;",
      "}",
    ].join("\n") + "\n" }]));
    expect(fn(report, "arrows")).toMatchObject({ nesting: 1, bumps: 0, cognitive: 3 });
    expect(fn(report, "template")).toMatchObject({ nesting: 1, bumps: 0, cognitive: 4 });
    expect(fn(report, "sides")).toMatchObject({ nesting: 0, cognitive: 2 });
    expect(fn(report, "nested").cognitive).toBeGreaterThanOrEqual(2);
    expect(fn(report, "heads")).toMatchObject({ conditionOperators: 1 });
  });

  it("reads an arrow inside a template literal's ${ } as a function of its own, as it reads one outside a template (AFK-10593)", async () => {
    const { report } = await read(work([{ side: "head", path: "t.ts", text: [
      "export function inside(xs: number[], a: boolean) {",
      "  return `${xs.map((x) => x > 1 ? \"a\" : x > 2 ? \"b\" : \"c\").join(\",\")} ${a && xs.length ? \"y\" : \"n\"}`;",
      "}",
      "export function outside(xs: number[], a: boolean) {",
      "  return xs.map((x) => x > 1 ? \"a\" : x > 2 ? \"b\" : \"c\").join(\",\") + (a && xs.length ? \"y\" : \"n\");",
      "}",
      // A ${ } at the start of the file's last template leaves what follows read: a type alias, then a function.
      "export const SHAPE = `^(${[...\"ab\"].join(\"|\")})$`;",
      "export type Pick = (a: number) => void;",
      "export function after(a: boolean) { return a ? 1 : 2; }",
    ].join("\n") + "\n" }]));
    const arrows = report.functions.filter((f) => f.name === "(anonymous)");
    expect(arrows.map((f) => f.line)).toEqual([2, 5]);
    for (const name of ["inside", "outside"]) expect(fn(report, name)).toMatchObject({ complexity: 3, cognitive: 2 });
    for (const arrow of arrows) expect(arrow).toMatchObject({ complexity: 3, cognitive: 3 });
    expect(fn(report, "after").complexity).toBe(2);
    expect(report.files[0]).toMatchObject({ functions: 5, averageComplexity: 2.8 });
  });

  it("reads each function of a TSX file to its own end, where lizard's TSX reader runs one on to the file's end (AFK-11802)", async () => {
    const { report } = await read(work([{ side: "head", path: "c.tsx", text: [
      // An apostrophe in an element's text, and a quote, after a // too: no string opens, so the brace that ends the function ends it.
      "export function Said({ ok }: { ok: boolean }) {",
      "  if (ok) return <p>The gateway's last apply failed.</p>;",
      '  return <p>Press "Retry" or wait.</p>;',
      "}",
      "export function AfterSaid() {",
      "  return <p>See https://fixture.test/held: it isn't held, and won't be.</p>;",
      "}",
      // A comment between ( and an element: the element, and its text's apostrophe, are read as JSX still.
      "export function Commented({ stale }: { stale: boolean }) {",
      "  return stale ? (",
      "    // Says so in words.",
      "    <span>It can't be drawn.</span>",
      "  ) : null;",
      "}",
      "export function AfterCommented() {",
      "  return <span>It's none.</span>;",
      "}",
      // A closing tag whose dotted name has a _ closes its element, and the elements around it.
      "export function Menu({ go }: { go: () => void }) {",
      "  return (",
      "    <ul>",
      "      <MENU_PARTS.Item onClick={go}>Open</MENU_PARTS.Item>",
      "    </ul>",
      "  );",
      "}",
      "export function AfterMenu() {",
      "  return <ul />;",
      "}",
    ].join("\n") + "\n" }]));
    expect(report.functions.map((f) => [f.name, f.line, f.endLine])).toEqual([
      ["Said", 1, 4],
      ["AfterSaid", 5, 7],
      ["Commented", 8, 13],
      ["AfterCommented", 14, 16],
      ["Menu", 17, 23],
      ["AfterMenu", 24, 26],
    ]);
    expect(fn(report, "Said")).toMatchObject({ returns: 2, complexity: 2 });
  });

  it("reads a TSX file with thousands of quotes in its text in one reading of its tokens, not one a quote (AFK-11802)", async () => {
    // 3,000 apostrophes, one to a paragraph, each opening a string a reading from the file's start for each would take minutes over.
    const paragraphs = 1_000;
    const text = Array.from({ length: paragraphs }, (_, i) => [
      `export function Para${i}() {`,
      "  return (",
      "    <section>",
      ...Array.from({ length: 3 }, () => "      <p>It's yours to take, and yours to keep.</p>"),
      "    </section>",
      "  );",
      "}",
    ].join("\n")).join("\n") + "\n";
    const started = performance.now();
    const { report } = await read(work([{ side: "head", path: "page.tsx", text }]));
    const tookMs = performance.now() - started;
    expect(report.functions.map((f) => [f.name, f.line, f.endLine])).toEqual(Array.from({ length: paragraphs }, (_, i) => [`Para${i}`, 9 * i + 1, 9 * i + 9]));
    // Read once, it takes about a second; a reading for each quote took minutes.
    expect(tookMs).toBeLessThan(20_000);
  });

  it("counts cognitive complexity as lizard's -Ecognitive does where lizard reads the code right", async () => {
    const dir = work([{ side: "head", path: "deep.ts", text: TS }]);
    const { report } = await read(dir);
    const lizard = execFileSync("python3", ["-I", "-c", `import sys; sys.path[:0] = sys.argv[1:3]; import lizard; sys.exit(lizard.main(["lizard", "-Ecognitive", "--csv", sys.argv[3]]))`, path.join(dir, "tool", path.basename(TOOL_FILES[1])), path.join(dir, "tool", path.basename(TOOL_FILES[2])), path.join(dir, "head", "deep.ts")], { cwd: tmpdir(), encoding: "utf8" });
    const theirs = lizard.split("\n").find((l) => l.includes('"deep"'))!;
    expect(theirs).toContain(`,${fn(report, "deep").cognitive}`);
    expect(fn(report, "deep").cognitive).toBe(20);
  });

  it("counts no branch for a JavaScript or TypeScript parameter's default value, which lizard does", async () => {
    const { report } = await read(work([{ side: "head", path: "d.ts", text: "export function f(a: number | null = null, b = false, c = (x: number) => x) {\n  return a === b ? 1 : 2;\n}\n" }]));
    expect(fn(report, "f").complexity).toBe(2);
    // With the default arrow, a function of its own at 1.
    expect(report.files[0].averageComplexity).toBe(1.5);
  });

  it("reads a test file's runs of asserts, an assert over several lines one statement", async () => {
    const { report } = await read(work([{ side: "head", path: "thing.test.ts", text: 'it("checks", async () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n  expect(\n    3,\n  ).toBe(3);\n  expect(4).toBe(4);\n  const x = 1;\n  expect(x).toBe(1);\n  expect(x).toBe(1);\n});\n' }, { side: "head", path: "thing.ts", text: "expect(1);\nexpect(2);\nexpect(3);\nexpect(4);\n" }]));
    expect(report.files.find((f) => f.path === "thing.test.ts")!.assertionRuns).toEqual([4, 2]);
    expect(report.files.find((f) => f.path === "thing.ts")!.assertionRuns).toEqual([]);
  });

  it("heeds no comment of the branch's: a forgive keeps its function, and GENERATED CODE ends nothing", async () => {
    const { report } = await read(work([{ side: "head", path: "f.ts", text: "// #lizard forgive\nexport function hidden(a: number, b: number) {\n  return a + b;\n}\n/* GENERATED CODE */\nexport function after(a: number) {\n  if (a) { return 1; }\n  return 2;\n}\n" }]));
    expect(report.functions.map((f) => f.name)).toEqual(["hidden", "after"]);
  });

  it("lists a file no reader reads and one that isn't UTF-8, reads .mts as TypeScript, and a name with a newline or quotes stays in its field", async () => {
    const odd = 'a\n"function","head","x.ts","forged","1","1","1","99","0","0","0","0","0","0","0"\nb.ts';
    const { report } = await read(work([
      { side: "head", path: "run.sh", text: "echo hi\n" },
      { side: "head", path: "bad.ts", text: Buffer.from([0x65, 0x78, 0x20, 0xff, 0xfe, 0x0a]) },
      { side: "head", path: "agent.mts", text: "export function f(a: number) { return a; }\n" },
      { side: "head", path: odd, text: "export function x() { return 1; }\n" },
    ]));
    expect(report.unread).toEqual([{ side: "head", path: "run.sh" }]);
    expect(report.errors).toEqual([{ side: "head", path: "bad.ts", why: "not UTF-8" }]);
    expect(report.files.find((f) => f.path === "agent.mts")?.language).toBe("typescript");
    expect(report.functions.map((f) => [f.path, f.name])).toEqual([
      ["agent.mts", "f"],
      [odd, "x"],
    ]);
  });

  it("finds a block repeated in a file, at each side, with a digest of its lines", async () => {
    const body = Array.from({ length: 12 }, (_, i) => `  const v${i} = items.reduce((sum, item) => sum + item.price * ${i}, rate);`).join("\n");
    const one = `export function first(items, rate) {\n${body}\n  return rate;\n}\n`;
    const two = `export function second(items, rate) {\n${body}\n  return rate;\n}\n`;
    const { report } = await read(work([{ side: "base", path: "a.ts", text: one }, { side: "head", path: "a.ts", text: one + two }]), "--duplicates");
    expect(report.duplicates.filter((d) => d.side === "base")).toEqual([]);
    const head = report.duplicates.filter((d) => d.side === "head");
    expect(head.map((d) => [d.path, d.line])).toEqual([["a.ts", 1], ["a.ts", 16]]);
    expect(head[0].endLine - head[0].line).toBeGreaterThanOrEqual(10);
  });

  it("gives each function the digests of its own lines with --digests alone, a wrapped signature read as one line and a nested function's body left to it (AFK-10594)", async () => {
    const base = 'export function readEntries(items: string[], limit: number) {\n  const kept = items.filter((x) => {\n    return x.length > 0;\n  });\n\n  if (kept.length > limit) {\n    return kept.slice(0, limit);\n  }\n  return kept;\n}\n';
    const head = 'export function readEntries(\n  items: string[],\n  limit: number,\n) {\n  const kept = items.filter((x) => {\n    return x.length > 0;\n  });\n  if (kept.length > limit) {\n    return kept.slice(0, limit);\n  }\n  return kept;\n}\n';
    const dir = work([{ side: "base", path: "a.ts", text: base }, { side: "head", path: "a.ts", text: head }]);
    const { report } = await read(dir, "--digests");
    const at = (side: string, name: string) => report.functions.find((f) => f.side === side && f.name === name)!;
    // The signature, the line the callback starts on, the if, its return and the last return: no blank line, no bracket alone, nothing of the callback's body.
    expect(at("base", "readEntries").digests).toHaveLength(5);
    expect(at("head", "readEntries").digests).toEqual(at("base", "readEntries").digests);
    expect(at("head", "(anonymous)").digests).toHaveLength(2);
    expect(at("head", "(anonymous)").digests).toEqual(at("base", "(anonymous)").digests);
    expect(at("head", "(anonymous)").digests[0]).toBe(at("head", "readEntries").digests[1]);
    expect(at("head", "readEntries").digests.every((d) => /^[0-9a-f]{12}$/.test(d))).toBe(true);
    expect((await read(dir)).report.functions.map((f) => f.digests)).toEqual([[], [], [], []]);
  });

  it("takes no block of imports alone for a repeat, which lizard reads as alike by their shape", async () => {
    // Lines of one shape lizard collapses, so each names one to three things, as a module's imports do.
    const imports = (prefix: string) => Array.from({ length: 14 }, (_, i) => `import { ${Array.from({ length: 1 + (i % 3) }, (_, j) => `${prefix}${i}x${j}`).join(", ")} } from "./${prefix}-${i}";`).join("\n") + "\n";
    const { report } = await read(work([{ side: "head", path: "a.ts", text: imports("a") }, { side: "head", path: "b.ts", text: imports("b") }]), "--duplicates");
    expect(report.duplicates).toEqual([]);
  });

  it("takes two rows of a table, alike in shape but not in their constants, for no repeat, and a copy for one", async () => {
    const row = (name: string, n: number) => `  it("reads ${name}", async () => {\n    const got = parse("${name}-${n}", { size: ${n}, strict: true });\n    expect(got.name).toBe("${name}");\n    expect(got.size).toBe(${n});\n    expect(got.parts).toEqual(["${name}", "${n}"]);\n    expect(got.strict).toBe(true);\n    expect(got.errors).toEqual([]);\n    expect(got.warnings).toEqual([]);\n    expect(got.source).toBe("${name}-${n}");\n  });\n`;
    const table = `describe("parse", () => {\n${row("alpha", 1)}${row("beta", 2)}${row("gamma", 3)}});\n`;
    const body = (v: string) =>
      [
        `  const ${v}Total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);`,
        `  const ${v}Taxed = ${v}Total * (1 + rate);`,
        `  if (${v}Taxed > limit) {`,
        `    console.log("over the limit", ${v}Taxed, limit);`,
        `    notify(owner, "over", ${v}Taxed);`,
        "  }",
        `  const ${v}Rounded = Math.round(${v}Taxed * 100) / 100;`,
        `  const ${v}Label = \`\${owner}: \${${v}Rounded}\`;`,
        `  history.push({ owner, rounded: ${v}Rounded, at: Date.now() });`,
        "  save(history);",
        `  render(${v}Label);`,
        `  return ${v}Rounded;`,
      ].join("\n");
    const copies = `export function first(items, rate, limit, owner, history) {\n${body("a")}\n}\nexport function second(items, rate, limit, owner, history) {\n${body("a")}\n}\n`;
    const { report } = await read(work([{ side: "head", path: "table.test.ts", text: table }, { side: "head", path: "copies.ts", text: copies }]), "--duplicates");
    expect(report.duplicates.map((d) => [d.path, d.line])).toEqual([["copies.ts", 1], ["copies.ts", 15]]);
  });

  it("exits 4 where lizard's modules won't import from the wheels, and never imports lizard.py, whose exits are lizard's own", async () => {
    const dir = work([]);
    rmSync(path.join(dir, "tool", path.basename(TOOL_FILES[1])));
    const r = spawnSync("python3", ["-I", path.join(dir, "tool", "code_health.py"), path.join(dir, "read.list"), path.join(dir, "out.csv")], { cwd: tmpdir(), encoding: "utf8" });
    expect(r.status).toBe(4);
    expect(r.stderr).toMatch(/lizard's modules wouldn't import/);
    const whole = work([]);
    const loaded = spawnSync("python3", ["-I", "-c", "import runpy, sys; sys.argv = [sys.argv[1]]; runpy.run_path(sys.argv[0], run_name='afk'); print('lizard' in sys.modules)", path.join(whole, "tool", "code_health.py")], { cwd: tmpdir(), encoding: "utf8" });
    expect(loaded.stdout.trim()).toBe("False");
  });

  it("exits 3 where it can't read its list, and writes no report", async () => {
    const dir = work([]);
    writeFileSync(path.join(dir, "read.list"), "sideways\0a.ts\0");
    const r = spawnSync("python3", ["-I", path.join(dir, "tool", "code_health.py"), path.join(dir, "read.list"), path.join(dir, "out.csv")], { cwd: tmpdir(), encoding: "utf8" });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/couldn't read the list/);
  });

  it("refuses a path that leaves its side's directory", async () => {
    const dir = work([{ side: "head", path: "ok.ts", text: "export const a = 1;\n" }]);
    writeFileSync(path.join(dir, "read.list"), "head\0../tool/code_health.ts\0");
    const { report } = await read(dir);
    expect(report.errors).toEqual([{ side: "head", path: "../tool/code_health.ts", why: "its path leaves its side's directory" }]);
  });
});
