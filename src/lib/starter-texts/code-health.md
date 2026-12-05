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
