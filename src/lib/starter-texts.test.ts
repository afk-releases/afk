import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { limitsTable } from "./code-health-limits";
import { policyShape } from "./policies";
import { sentencesIn } from "./rule-text";
import { adoptedVersion, CODE_HEALTH_CHANGES, codeHealthStarter, dependencyDirectionStarter, readStarterText, STARTERS, testShapeStarter } from "./starter-texts";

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

/** A starter text adopted as a product's standard does: under a `## <title>` heading, in a policy with parts. */
function adopted(title: string, text: string) {
  const standard = ["# Verification standard", "", "## Pages", "", "Applies to: `src/pages/**`", "", `## ${title}`, "", text].join("\n");
  const section = policyShape(standard)?.core.find((s) => s.heading === title);
  if (!section) throw new Error(`no ${title} section read`);
  return section;
}

/** Each `N.` line of an earlier version's numbered list stands word for word in the rule headed `### N.`, and no rule is added. */
function expectRulesKept(earlier: string, text: string) {
  const old = [...earlier.matchAll(/^(\d+)\. (.+)$/gm)].map((m) => ({ n: m[1], words: m[2] }));
  const title = /^\*\*(.+?)\*\*/.exec(text)![1];
  const lines = text.split("\n");
  const { rules } = adopted(title, text);
  expect(rules.map((r) => r.heading.split(" ")[0])).toEqual(old.map((o) => `${o.n}.`));
  for (const [i, rule] of rules.entries()) {
    const start = text.split("\n").indexOf(`### ${rule.heading}`);
    const end = rules[i + 1] ? lines.indexOf(`### ${rules[i + 1].heading}`) : lines.length;
    const under = lines.slice(start + 1, end).map((l) => l.replace(/^> /, "")).join("\n");
    expect(under, rule.heading).toContain(old[i].words);
  }
}

/** Version 4, rules as headings with statements (AFK-12739), as Laurence signed it. */
const TEST_SHAPE_V4 = `
**Test shape** (starter version 4)

A test pays for what it reaches. These rules keep the suite quick and cheap as the product grows, without making change dear.

**Measures.** These rules serve two measures, which the codebase pass reads and this product's Quality register targets: the share of the suite's time that the median landing's change reaches through imports, and the share of the suite's time spent loading modules. Beside them stand the check times the register sets. Rules 2 to 4 keep the first small, since a test that goes through a stand-in reaches only the logic it tests. Rules 4 and 6 keep the second small, since a test loads only what it needs.

**Edges.** An edge is anything a test pays to reach: time (a database, git, a build), scarce hardware (a Mac, a simulator, a device), money (a paid API, a cloud account) or flakiness (the network, a real clock). This product's edges are those its architecture's views mark, each with the seam in front of it and where the edge's own tests run.

**Files not yet meeting these rules** are listed in this product's list, each with its cost per landing, and its todo or *when touched*.

### 1. Tests go through the real edges while the product is small

> While the product is small and changing, test through its real edges.

### 2. Each edge has a narrow seam in front of it

> Put a narrow seam in front of each edge from the start: an interface holding only the reads and writes the code needs.

### 3. Logic is tested through a stand-in, and the edge once against itself

> Test logic through a stand-in for the seam, and prove the edge's own side once, against the real edge, covering what the stand-ins assume.

Test logic through a stand-in for the seam. Prove the edge's own side once, against the real edge, covering what the stand-ins assume.

### 4. A test moves down to its seam only once the seam has stopped moving

> Push a test down to its seam only once that seam's interface hasn't changed for four weeks, and until then make its fixtures cheaper or its real edge cheaper to reach, naming in the proof what any processes of its own add to the check's memory peak.

Push a test down to its seam only once that seam has stopped moving, meaning its interface hasn't changed for four weeks. Until then, make the test's fixtures cheaper, such as a prepared state restored per test rather than built per test. Where a file's time goes to reaching the real edge rather than to its fixtures, make the edge cheaper to reach while it stays real, such as starting the many processes its code starts from a small process of its own rather than from the large one that runs the tests. A cheaper way that starts processes of its own names in its proof what they add to the check's memory peak, against the room the check keeps.

### 5. A test asserts on outcomes

> Assert on outcomes, not on the calls a stand-in received.

### 6. A test that needs an expensive edge runs where the edge is

> A test that needs an expensive edge runs where the edge is and holds only what needs it, and logic that runs on a Mac only because its file imports a macOS framework is split out.

A test that needs an expensive edge runs where the edge is, and holds only what needs it. Logic that runs on a Mac only because its file imports a macOS framework is split out.

### 7. New tests follow these rules, and a listed file is never made worse

> New tests follow these rules, whatever the file around them does, and a file on the list of files not yet meeting them is never made worse.

New tests follow these rules, whatever the file around them does. A file on the list of files not yet meeting them is never made worse.

### 8. No gate is cut to save cost

> No gate is cut to save cost, and capacity is added instead.

No gate is cut to save cost. Capacity is added instead.

### 9. A missed measure gets a decision for each file that dominates it

> When a measure misses its target, the tech lead decides for each test file that dominates it, from a split of the file's time by cause, whether to push it down, make its fixtures cheaper, make its edge cheaper to reach or narrow what it loads.

When a measure misses its target, the tech lead decides for each test file that dominates it, from a split of the file's time by cause: between what it sends its edges, its fixtures, the processes it starts and the modules it loads. Push it down where the seam behind it has stopped moving; otherwise make its fixtures cheaper, make its edge cheaper to reach while it stays real, or narrow what it loads. What a file reaches doesn't say where its time goes, so a todo filed for a file asks for that split first and names its fix from it.
`;

/** Version 5, AFK-3340's draft carried onto version 4 by AFK-12400, as Laurence signed it on 17 Dec 2026. */
const TEST_SHAPE_V5 = `
**Test shape** (starter version 5)

A test pays for what it reaches. These rules keep the suite quick and cheap as the product grows, without making change dear.

**Measures.** These rules serve two measures, which the codebase pass reads and this product's Quality register targets: the share of the suite's time that the median landing's change reaches through imports, and the share of the suite's time spent loading modules. Beside them stand the check times the register sets, and the suite's cost a test: its files' summed time over its tests, never its wall time, which falls whenever capacity is added. Rules 2 to 4 keep the first small, since a test that goes through a stand-in reaches only the logic it tests. Rules 4 and 6 keep the second small, since a test loads only what it needs.

**Edges.** An edge is anything a test pays to reach: time (a database, git, a build), scarce hardware (a Mac, a simulator, a device), money (a paid API, a cloud account) or flakiness (the network, a real clock). This product's edges are those its architecture's views mark, each with the seam in front of it and where the edge's own tests run.

**Files not yet meeting these rules** are listed in this product's list, each with its cost per landing, and its todo or *when touched*.

### 1. Tests go through the real edges while the product is small

> While the product is small and changing, test through its real edges.

### 2. Each edge has a narrow seam in front of it

> Put a narrow seam in front of each edge from the start: an interface holding only the reads and writes the code needs.

### 3. Logic is tested through a stand-in, and the edge once against itself

> Test logic through a stand-in for the seam, and prove the edge's own side once, against the real edge, covering what the stand-ins assume.

Test logic through a stand-in for the seam. Prove the edge's own side once, against the real edge, covering what the stand-ins assume.

### 4. A test moves down to its seam only once the seam has stopped moving

> Push a test down to its seam only once that seam's interface hasn't changed for four weeks, and until then make its fixtures cheaper or its real edge cheaper to reach, naming in the proof what any processes of its own add to the check's memory peak.

Push a test down to its seam only once that seam has stopped moving, meaning its interface hasn't changed for four weeks. Until then, make the test's fixtures cheaper, such as a prepared state restored per test rather than built per test. Where a file's time goes to reaching the real edge rather than to its fixtures, make the edge cheaper to reach while it stays real, such as starting the many processes its code starts from a small process of its own rather than from the large one that runs the tests. A cheaper way that starts processes of its own names in its proof what they add to the check's memory peak, against the room the check keeps.

### 5. A test asserts on outcomes

> Assert on outcomes, not on the calls a stand-in received.

### 6. A test that needs an expensive edge runs where the edge is

> A test that needs an expensive edge runs where the edge is and holds only what needs it, and logic that runs on a Mac only because its file imports a macOS framework is split out.

A test that needs an expensive edge runs where the edge is, and holds only what needs it. Logic that runs on a Mac only because its file imports a macOS framework is split out.

### 7. New tests follow these rules, and a check holds a listed file to never being made worse

> New tests follow these rules, whatever the file around them does, and a file on the list of files not yet meeting them is never made worse, which a check holds on every landing rather than review alone.

New tests follow these rules, whatever the file around them does. A file on the list of files not yet meeting them is never made worse. A check holds this on every landing, not review alone: it fails a new test that takes longer than the bound the product sets, and a change that adds to the time or the asserted calls of a listed file, unless the change says why, for its review to read.

### 8. No gate is cut to save cost

> No gate is cut to save cost, and capacity is added instead.

No gate is cut to save cost. Capacity is added instead.

### 9. A missed measure gets a decision for each file that dominates it

> When a measure misses its target, the tech lead decides for each test file that dominates it, from a split of the file's time by cause, whether to push it down, make its fixtures cheaper, make its edge cheaper to reach or narrow what it loads.

When a measure misses its target, the tech lead decides for each test file that dominates it, from a split of the file's time by cause: between what it sends its edges, its fixtures, the processes it starts and the modules it loads. Push it down where the seam behind it has stopped moving; otherwise make its fixtures cheaper, make its edge cheaper to reach while it stays real, or narrow what it loads. What a file reaches doesn't say where its time goes, so a todo filed for a file asks for that split first and names its fix from it.
`;

/** Version 2, rules as headings with statements (AFK-12739), as Laurence signed it. */
const DEPENDENCY_DIRECTION_V2 = `
**Dependency direction** (starter version 2)

When a module imports from a module above it, or from one that imports it back, the two change together: a change to either reaches both, and every test that loads either. These rules keep the reach of each change small as the product grows.

**Measures.** These rules serve two measures, which the codebase pass reads and this product's Quality register targets: the largest group of modules that reach each other through imports, counting lazy ones, as a share of all modules; and propagation cost, the average share of the modules a change to one module can reach. Rules 1 and 2 keep the first at none. Rules 1, 3 and 4 keep the second small.

**Layers.** This product's layers are named here, lowest first, each with the paths it holds. At the least, name the model and the storage at the bottom and the entry points at the top. A module may import from its own layer and the layers below it.

### 1. No module imports from a layer above its own

> No module imports from a layer above its own.

### 2. No import cycle between modules

> No import cycle between modules, at load or through a lazy import, and a lazy import is for start-up cost, never to break a cycle.

No import cycle between modules, at load or through a lazy import. A lazy import is for start-up cost, never to break a cycle.

### 3. Code above hands in what code below needs

> Where code below needs something from above, the code above hands it in, as a parameter, a callback, or an interface declared below and set from above, and code below never reaches up for it.

Where code below needs something from above, the code above hands it in: a parameter, a callback, or an interface declared below and set from above. Code below never reaches up for it.

### 4. A type lives in the lowest module that needs it

> A type lives in the lowest module that needs it, so type-only imports point the same way.

### 5. The product's own check holds rules 1 to 4 on every landing

> The product's own check holds rules 1 to 4 on every landing, failing what a change adds and listing whatever breaks the rules today, each entry with why, which a change that clears an entry removes and a change that adds one explains.

The product's own check holds rules 1 to 4 on every landing. It fails what a change adds, an import or an entry, and reads figures such as the size of a cyclic group without holding them. Whatever breaks the rules today is listed in the check, each entry with why. A change that clears an entry removes it, and a change that adds one says why, for its review to read.

### 6. A listed module is never made worse

> A change that touches a listed module never makes it worse, and puts it right where the fix is small.
`;

/** Version 2, rules as headings with statements (AFK-12739), as Laurence signed it. */
const CODE_HEALTH_V2 = `
**Code health** (starter version 2)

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

**Files not yet meeting these rules** are listed in this product's *Code health files list*, each with its findings, and its todo or *when touched*.

### 1. New code carries no smell

> A new function carries no smell, and a new file none.

### 2. A function a change touches gets no worse

> A function a change touches gains no smell and gets no worse on any it had, and is put right where the fix is small.

### 3. A function already past a limit is split before it gets worse

> A change that would make worse a function already past a limit splits it first.

### 4. Code a change doesn't touch is left alone

> Code a change doesn't touch is left alone, and file lines and file complexity are held only in a new file.

### 5. An exception is explained in a commit body

> An exception is named in a commit body with its file and function and why its shape is inherent, a todo to split it later being no explanation, and the review judges the explanation.

An exception is named in a commit body: its file and function, and why its shape is inherent, such as a table, a parser's dispatch with one branch per token, or generated code. A todo to split it later is no explanation. The review judges the explanation.

### 6. The platform's reading measures every change

> The platform's reading measures every change against these limits, and a function in a language the reading can't measure is read by eye against the same limits.

The platform's reading measures every change against these limits. A function in a language the reading can't measure is read by eye against the same limits.

### 7. Primitive obsession is read by the review

> Primitive obsession, where bare strings and numbers stand for the domain's own things, and string-heavy arguments are read by the review, not measured.

### 8. A limit may be tightened, never loosened

> This product may tighten a limit here, never loosen one.
`;

/** Version 3, rule 5 naming an exception as the reading counts it, as AFK-13162 put it to Laurence, who signed it on 8 Dec 2026 (answer 16d98d41). */
const CODE_HEALTH_V3 = `
**Code health** (starter version 3)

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

**Files not yet meeting these rules** are listed in this product's *Code health files list*, each with its findings, and its todo or *when touched*.

### 1. New code carries no smell

> A new function carries no smell, and a new file none.

### 2. A function a change touches gets no worse

> A function a change touches gains no smell and gets no worse on any it had, and is put right where the fix is small.

### 3. A function already past a limit is split before it gets worse

> A change that would make worse a function already past a limit splits it first.

### 4. Code a change doesn't touch is left alone

> Code a change doesn't touch is left alone, and file lines and file complexity are held only in a new file.

### 5. An exception is explained in a commit body

> An exception is named in a commit body with why its shape is inherent, a function in one paragraph or list item that names the path of its file, its own name and the name of each limit it is past, a todo to split it later being no explanation, and the review judges the explanation.

An exception is named in a commit body, with why its shape is inherent, such as a table, a parser's dispatch with one branch per token, or generated code. A limit is named by its name in the Limits table's Smell column, such as "complexity" or "nesting", in capitals or not. A function is named in one paragraph or list item of a commit message that gives the path of its file, its own name and the name of each limit it is past. A file is named in one commit message by its path and the name of each limit it is past, and a duplicated block by the path of any block in its group and "duplicated lines". A path alone names nothing, and a function with no name of its own is never explained, since naming it is the fix. A todo to split it later is no explanation. The review judges the explanation.

### 6. The platform's reading measures every change

> The platform's reading measures every change against these limits, and a function in a language the reading can't measure is read by eye against the same limits.

The platform's reading measures every change against these limits. A function in a language the reading can't measure is read by eye against the same limits.

### 7. Primitive obsession is read by the review

> Primitive obsession, where bare strings and numbers stand for the domain's own things, and string-heavy arguments are read by the review, not measured.

### 8. A limit may be tightened, never loosened

> This product may tighten a limit here, never loosen one.
`;

/** A Code health text cut around its rule 5: the words before it, the rule, and the words after it. */
function aroundRule5(text: string): { before: string; rule: string; after: string } {
  const start = text.indexOf("### 5.");
  const end = text.indexOf("### 6.");
  return { before: text.slice(0, start), rule: text.slice(start, end), after: text.slice(end) };
}

describe("the Test shape starter text", () => {
  it("is version 5, word for word as the user signed it", () => {
    const starter = testShapeStarter();
    expect(starter.version).toBe(5);
    expect(starter.text).toBe(TEST_SHAPE_V5.slice(1));
  });

  it("keeps every word of version 4 but its version line, its Measures paragraph and rule 7", () => {
    const cut = (text: string) => {
      const lines = text.split("\n");
      const r7 = lines.findIndex((l) => l.startsWith("### 7."));
      const r8 = lines.findIndex((l) => l.startsWith("### 8."));
      return lines.filter((l, i) => i > 0 && !l.startsWith("**Measures.**") && (i < r7 || i >= r8));
    };
    expect(cut(testShapeStarter().text)).toEqual(cut(TEST_SHAPE_V4.slice(1)));
  });

  it("keeps every rule of version 3 word for word under its number", () => {
    expectRulesKept(TEST_SHAPE_V3, testShapeStarter().text);
  });

  it("names no product", () => {
    const { text } = testShapeStarter();
    expect(text).not.toMatch(/\bafk\b/i);
    expect(text).toContain("This product's edges");
  });
});

describe("the Dependency direction starter text", () => {
  it("is version 2, word for word as the user signed it", () => {
    const starter = dependencyDirectionStarter();
    expect(starter.version).toBe(2);
    expect(starter.text).toBe(DEPENDENCY_DIRECTION_V2.slice(1));
  });

  it("keeps every rule of version 1 word for word under its number", () => {
    expectRulesKept(APPENDIX_DEPENDENCY_DIRECTION_V1, dependencyDirectionStarter().text);
  });

  it("names no product", () => {
    const { text } = dependencyDirectionStarter();
    expect(text).not.toMatch(/\bafk\b/i);
    expect(text).toContain("This product's layers");
  });
});

describe("the Code health starter text (AFK-10363)", () => {
  it("is version 3, word for word as the user signed it", () => {
    const starter = codeHealthStarter();
    expect(starter.version).toBe(3);
    expect(starter.text).toBe(CODE_HEALTH_V3.slice(1));
  });

  it("keeps every word of version 2 but its version line and rule 5, and says what versions 2 and 3 changed", () => {
    const v2 = aroundRule5(CODE_HEALTH_V2.slice(1).replace("(starter version 2)", "(starter version 3)"));
    const v3 = aroundRule5(codeHealthStarter().text);
    expect(v3.before).toBe(v2.before);
    expect(v3.after).toBe(v2.after);
    expect(v3.rule).not.toBe(v2.rule);
    expect(v3.rule.split("\n")[0]).toBe(v2.rule.split("\n")[0]);
    expect(CODE_HEALTH_CHANGES[2]).toBeTruthy();
    expect(CODE_HEALTH_CHANGES[3]).toBeTruthy();
  });

  it("keeps every rule of version 1 but rule 5 word for word under its number", () => {
    const v1 = CODE_HEALTH_V1.replace(/^5\. .+$/m, "5. An exception is named in a commit body");
    expectRulesKept(v1, codeHealthStarter().text);
  });


  it("carries the limits' decider's table, so neither restates the other", () => {
    const { text } = codeHealthStarter();
    const table = text.split("\n").filter((line) => line.startsWith("|")).join("\n");
    expect(table).toBe(limitsTable());
  });

  // Until AFK-10370 the text waited outside STARTERS for afk's week; the wave now brings it, needing no views.
  it("names no product, and is among the starters the wave brings, with what each version changed", () => {
    const { text } = codeHealthStarter();
    expect(text).not.toMatch(/\bafk\b/i);
    expect(STARTERS.find((s) => s.title === "Code health")).toMatchObject({ read: codeHealthStarter, changes: CODE_HEALTH_CHANGES, needsViews: false });
    expect(STARTERS.filter((s) => s.needsViews).map((s) => s.title)).toEqual(["Test shape", "Dependency direction"]);
  });
});

describe("every starter text's rules (AFK-12739)", () => {
  it("are headings that each open with a one-sentence statement, as policyShape reads them", () => {
    for (const { title, read } of STARTERS) {
      const { rules, quoted } = adopted(title, read().text);
      expect(rules.length, title).toBeGreaterThan(0);
      for (const r of rules) {
        expect(r.statement, `${title}: ${r.heading}`).not.toBeNull();
        expect(sentencesIn(r.statement!), `${title}: ${r.heading}`).toBe(1);
      }
      expect(quoted, title).not.toContain("No statement yet");
    }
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
