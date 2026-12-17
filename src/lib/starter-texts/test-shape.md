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
