import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { limitsTable } from "./code-health-limits";
import { adoptedVersion, codeHealthStarter, dependencyDirectionStarter, readStarterText, STARTERS, testShapeStarter } from "./starter-texts";

/** Version 3 as AFK-8395 put it to the user, who signed it on 22 Nov 2026; version 2 was AFK-5132's plan's appendix. */
const TEST_SHAPE_V3 = `
**Test shape** (starter version 3)

A test pays for what it reaches. These rules keep the suite quick and cheap as the product grows, without making change dear.

**Measures.** These rules serve two measures, which the codebase pass reads and this product's Quality register targets: the share of the suite's time that the median landing's change reaches through imports, and the share of the suite's time spent loading modules. Beside them stand the check times the register sets. Rules 2 to 4 keep the first small, since a test that goes through a stand-in reaches only the logic it tests. Rules 4 and 6 keep the second small, since a test loads only what it needs.

**Edges.** An edge is anything a test pays to reach: time (a database, git, a build), scarce hardware (a Mac, a simulator, a device), money (a paid API, a cloud account) or flakiness (the network, a real clock). This product's edges are those its architecture's views mark, each with the seam in front of it and where the edge's own tests run.

1. While the product is small and changing, test through its real edges.
2. Put a narrow seam in front of each edge from the start: an interface holding only the reads and writes the code needs.
3. Test logic through a stand-in for the seam. Prove the edge's own side once, against the real edge, covering what the stand-ins assume.
4. Push a test down to its seam only once that seam has stopped moving, meaning its interface hasn't changed for four weeks. Until then, make the test's fixtures cheaper, such as a prepared state restored per test rather than built per test. Where a file's time goes to reaching the real edge rather than to its fixtures, make the edge cheaper to reach while it stays real, such as starting the many processes its code starts from a small process of its own rather than from the large one that runs the tests. A cheaper way that starts processes of its own names in its proof what they add to the check's memory peak, against the room the check keeps.
5. Assert on outcomes, not on the calls a stand-in received.
6. A test that needs an expensive edge runs where the edge is, and holds only what needs it. Logic that runs on a Mac only because its file imports a macOS framework is split out.
7. New tests follow these rules, whatever the file around them does. A file on the list of files not yet meeting them is never made worse.
8. No gate is cut to save cost. Capacity is added instead.
9. When a measure misses its target, the tech lead decides for each test file that dominates it, from a split of the file's time by cause: between what it sends its edges, its fixtures, the processes it starts and the modules it loads. Push it down where the seam behind it has stopped moving; otherwise make its fixtures cheaper, make its edge cheaper to reach while it stays real, or narrow what it loads. What a file reaches doesn't say where its time goes, so a todo filed for a file asks for that split first and names its fix from it.

**Files not yet meeting these rules** are listed in this product's list, each with its cost per landing, and its todo or *when touched*.
`;

/** Version 1 as AFK-5132's plan's appendix gives it, which the user signed on 5 Nov 2026. */
const APPENDIX_DEPENDENCY_DIRECTION_V1 = `
**Dependency direction** (starter version 1)

When a module imports from a module above it, or from one that imports it back, the two change together: a change to either reaches both, and every test that loads either. These rules keep the reach of each change small as the product grows.

**Measures.** These rules serve two measures, which the codebase pass reads and this product's Quality register targets: the largest group of modules that reach each other through imports, counting lazy ones, as a share of all modules; and propagation cost, the average share of the modules a change to one module can reach. Rules 1 and 2 keep the first at none. Rules 1, 3 and 4 keep the second small.

**Layers.** This product's layers are named here, lowest first, each with the paths it holds. At the least, name the model and the storage at the bottom and the entry points at the top. A module may import from its own layer and the layers below it.

1. No module imports from a layer above its own.
2. No import cycle between modules, at load or through a lazy import. A lazy import is for start-up cost, never to break a cycle.
3. Where code below needs something from above, the code above hands it in: a parameter, a callback, or an interface declared below and set from above. Code below never reaches up for it.
4. A type lives in the lowest module that needs it, so type-only imports point the same way.
5. The product's own check holds rules 1 to 4 on every landing. It fails what a change adds, an import or an entry, and reads figures such as the size of a cyclic group without holding them. Whatever breaks the rules today is listed in the check, each entry with why. A change that clears an entry removes it, and a change that adds one says why, for its review to read.
6. A change that touches a listed module never makes it worse, and puts it right where the fix is small.
`;

/** Version 1 as AFK-10363 put it to the user, who signed it on 26 Nov 2026 (answer 1db006c8). */
const CODE_HEALTH_V1 = `
**Code health** (starter version 1)

Code that is hard to read is slow and risky to change. These rules keep each function small and plain, so that new code passes the common analysers' out-of-the-box gates and code a change touches never gets worse.

**Measures.** These rules serve one measure, which the codebase pass reads and this product's Quality register targets: the share of new or changed functions landed each week that carry no Code health smell, a smell a commit body explains counted as a miss.

**Limits.** A function, or a file where the table says so, carries a smell where a figure is past its limit. Each limit is the most that CodeScene, SonarQube and Qlty all let pass with the rules they run out of the box.

| Smell | What it counts | Limit |
|---|---|---|
| complexity | a function's cyclomatic complexity | 8 (Clojure 7) |
| cognitive complexity | a function's cognitive complexity | 15 |
| lines | a function's lines of code | 69 (Clojure 49; Go and Perl 79) |
| arguments | a function's arguments | 4 (a constructor's 5) |
| nesting | how deep a function's control flow nests | 3 |
| bumps | a function's separate chunks of conditional logic nested 2 deep or more | 1 |
| operators in a condition | the logical operators in one condition | 1 |
| average complexity | the mean cyclomatic complexity of a file's functions | 3.9 (Go and Perl 4.9) |
| duplicated lines | the lines of a block repeated elsewhere | 9 |
| returns | a function's return statements | 5 |
| assertion blocks | a test file's blocks of 4 or more asserts in a row (in Clojure, 6) | 3 |
| file lines | a new file's lines of code | 999 (Clojure 399; Kotlin, Python, Ruby and Scala 599) |
| file complexity | a new file's total cognitive complexity | 49 |

1. A new function carries no smell, and a new file none.
2. A function a change touches gains no smell and gets no worse on any it had, and is put right where the fix is small.
3. A change that would make worse a function already past a limit splits it first.
4. Code a change doesn't touch is left alone, and file lines and file complexity are held only in a new file.
5. An exception is named in a commit body: its file and function, and why its shape is inherent, such as a table, a parser's dispatch with one branch per token, or generated code. A todo to split it later is no explanation. The review judges the explanation.
6. The platform's reading measures every change against these limits. A function in a language the reading can't measure is read by eye against the same limits.
7. Primitive obsession, where bare strings and numbers stand for the domain's own things, and string-heavy arguments are read by the review, not measured.
8. This product may tighten a limit here, never loosen one.

**Files not yet meeting these rules** are listed in this product's *Code health files list*, each with its findings, and its todo or *when touched*.
`;

describe("the Test shape starter text", () => {
  it("is version 3, word for word as the user signed it", () => {
    const starter = testShapeStarter();
    expect(starter.version).toBe(3);
    expect(starter.text).toBe(TEST_SHAPE_V3.slice(1));
  });

  it("names no product", () => {
    const { text } = testShapeStarter();
    expect(text).not.toMatch(/\bafk\b/i);
    expect(text).toContain("This product's edges");
  });
});

describe("the Dependency direction starter text", () => {
  it("is version 1, word for word as the plan's appendix gives it", () => {
    const starter = dependencyDirectionStarter();
    expect(starter.version).toBe(1);
    expect(starter.text).toBe(APPENDIX_DEPENDENCY_DIRECTION_V1.slice(1));
  });

  it("names no product", () => {
    const { text } = dependencyDirectionStarter();
    expect(text).not.toMatch(/\bafk\b/i);
    expect(text).toContain("This product's layers");
  });
});

describe("the Code health starter text (AFK-10363)", () => {
  it("is version 1, word for word as the user signed it", () => {
    const starter = codeHealthStarter();
    expect(starter.version).toBe(1);
    expect(starter.text).toBe(CODE_HEALTH_V1.slice(1));
  });

  it("carries the limits' decider's table, so neither restates the other", () => {
    const { text } = codeHealthStarter();
    const table = text.split("\n").filter((line) => line.startsWith("|")).join("\n");
    expect(table).toBe(limitsTable());
  });

  it("names no product, and waits for the wave's part to join the starters", () => {
    const { text } = codeHealthStarter();
    expect(text).not.toMatch(/\bafk\b/i);
    expect(STARTERS.map((s) => s.title)).not.toContain("Code health");
  });
});

describe("readStarterText", () => {
  const withFile = (body: string, run: (dir: string) => void) => {
    const dir = mkdtempSync(path.join(tmpdir(), "starter-"));
    try {
      writeFileSync(path.join(dir, "s.md"), body);
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("takes the version from the heading line", () => {
    withFile("**Test shape** (starter version 12)\n\nBody.\n", (dir) => {
      expect(readStarterText("s.md", "Test shape", dir)).toEqual({ version: 12, text: "**Test shape** (starter version 12)\n\nBody.\n" });
    });
  });

  it("refuses a file whose first line is not its version line", () => {
    withFile("**Test shape**\n\nBody.\n", (dir) => {
      expect(() => readStarterText("s.md", "Test shape", dir)).toThrow(/no version line/);
    });
    withFile("**Other** (starter version 1)\n", (dir) => {
      expect(() => readStarterText("s.md", "Test shape", dir)).toThrow(/no version line/);
    });
  });
});

describe("the starters the retrofit wave brings (AFK-3338)", () => {
  it("says what every version past the first changed", () => {
    for (const s of STARTERS) {
      const { version } = s.read();
      for (let v = 2; v <= version; v++) expect(s.changes[v], `${s.title} version ${v}`).toBeTruthy();
    }
  });

  it("reads the version a standard's section adopted, from its heading or its body, and nothing past the section", () => {
    const standard = [
      "# Verification standard",
      "## 1. Proof",
      "Any starter version 9 here is another section's.",
      "## Test shape",
      "*Adopted from afk's starter version 1.*",
      "### Files",
      "See the list.",
      "## Dependency direction (starter version 1)",
      "Layers.",
      "## Test shapes of old",
      "starter version 7",
    ].join("\n");
    expect(adoptedVersion(standard, "Test shape")).toBe(1);
    expect(adoptedVersion(standard, "Dependency direction")).toBe(1);
    expect(adoptedVersion("# Verification standard\n## Test shape\nNo line.\n", "Test shape")).toBeNull();
    expect(adoptedVersion("# Verification standard\n", "Test shape")).toBeNull();
  });
});
