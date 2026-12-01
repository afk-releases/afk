"""
afk's code-health reading (AFK-10364, the code-health plan's R2): lizard
1.26.1, read as a library from the wheels beside this file, measures each
file the list names, and afk's own pass over lizard's tokens adds what
lizard lacks. It writes one CSV report, which the hub reads and judges
against the limits in src/lib/code-health-limits.ts: this script measures,
and decides nothing.

    python3 -I code_health.py LIST REPORT [--duplicates] [--digests]

LIST holds NUL-separated pairs, a side (`base` or `head`) and a path
relative to that side's directory beside LIST (`<dir of LIST>/<side>/`).
Every file is read as text and never run, and nothing is imported from
beside LIST: run it as `python3 -I`, from a directory outside the files it
reads.

The report's rows, each a CSV record with its kind first:
- `file`, side, path, lizard's language, lines of code, functions, mean
  cyclomatic complexity, total cognitive complexity, the lengths of its runs
  of two or more asserts in a row, space-separated;
- `function`, side, path, name, first line, last line, lines of code,
  cyclomatic complexity (less a JavaScript or TypeScript default value), cognitive complexity, arguments (a Python
  method's `self` or `cls` left out), nesting, bumps,
  the most logical operators in one condition, returns, 1 where it is a
  constructor, and (with --digests alone) the digests of its own lines,
  space-separated; nesting, bumps and operators are empty in a language whose
  blocks lizard doesn't track (Ruby, Lua, Erlang and the like);
- `unread`, side, path: no reader of lizard's reads its language;
- `error`, side, path, why: the file couldn't be read;
- `duplicate`, side, group, path, first line, last line, the digest of
  its shape: one of a group of blocks lizard found repeated (with
  --duplicates alone), kept to those of one shape, its names aside and its
  constants kept, less any block of imports and brackets alone;
- `end`, how many rows came before it: a report without it was cut short.

Exits: 0 with the report written; 4 where lizard's modules won't import
from the wheels; 3 where this script couldn't read its list or write its
report; 1, Python's own, on anything else it didn't expect. lizard 1.26.1
exits by itself only from lizard.py and its command line (2, as its
`sys.exit(2)` calls do), and this script imports neither, so a reading
never ends on an exit of lizard's own.
"""
import csv
import hashlib
import itertools
import os
import re
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
WHEELS = ("lizard-1.26.1-py2.py3-none-any.whl", "pygments-2.21.0-py3-none-any.whl")
sys.path[:0] = [os.path.join(HERE, w) for w in WHEELS]

# The wheels' modules, never lizard.py, which this script doesn't import: a wheel that won't import exits 4.
try:
    from lizard_core.file_analyzer import (
        preprocessing, line_counter, token_counter, condition_counter)
    from lizard_core.file_info_builder import FileInfoBuilder
    from lizard_core.function_info import FunctionInfo
    from lizard_languages import get_reader_for
    from lizard_ext.cognitive_counter import BRACE_HEAD, HEAD, PAREN_HEAD
    from lizard_ext.cognitive_indent import _IndentCounter, _counter_for
    from lizard_ext.lizardduplicate import LizardExtension as Duplicates
    from lizard_languages.javascript_bindings import JavaScriptBindingsMixin
    from lizard_languages import javascript_templates, tsx
    from lizard_languages.token_pattern import compiled_token_pattern, tokens_in_span
    from lizard_languages.tsx import TSXReader, TSXTokenizer
    from lizard_languages.typescript import TypeScriptReader
    from lizard_languages.typescript_states import TypeScriptStates
except ImportError as e:
    sys.stderr.write("lizard's modules wouldn't import from %s: %s\n" % (", ".join(WHEELS), e))
    sys.exit(4)

SIDES = ("base", "head")
EXPRESSIONS = ("ternary", "lambda")
# What continues the structure before it at the top level: a catch opens a chunk of its own, as lizard tracks no try.
CONTINUATIONS = frozenset(("else", "else if", "elif", "elsif", "elseif"))
CONDITIONS = frozenset(("if", "else if", "elif", "elsif", "elseif", "loop", "while", "until", "unless"))
HEADS = (HEAD, PAREN_HEAD, BRACE_HEAD)
CONSTRUCTORS = frozenset(("constructor", "__init__", "init", "initialize", "new"))
# The fewest tokens a block repeats before lizard reports it, lizard's own default.
DUPLICATE_TOKENS = 70
# Extensions lizard's readers don't name, read by the reader of the language they are.
ALIASES = {"mts": "ts", "cts": "ts"}

for field in ("cognitive_complexity", "afk_returns", "afk_nesting", "afk_bumps", "afk_operators", "afk_defaults"):
    setattr(FunctionInfo, field, 0)


def comments(tokens, reader):
    """lizard's comment counter, less what a comment tells it: a branch's
    `#lizard forgive` would drop its function from the reading, and a
    comment saying GENERATED CODE would end the file's. Only the head's
    .gitattributes says a file is generated."""
    for token in tokens:
        comment = reader.get_comment_from_token(token)
        if comment is None:
            yield token
            continue
        for _ in comment.splitlines()[1:]:
            yield "\n"


class Measures(object):
    """Cognitive complexity, from one of lizard's -Ecognitive counters, and
    from the same counter's structures afk's nesting, bumps and operators in
    a condition, and each function's returns.

    Nesting is how many control structures (if, loop, switch, catch, else
    and the like) are open where one opens; a lambda or a ternary adds
    none. A bump is a chunk of a function's top-level control flow, an if
    with its else ifs and else, a loop, a switch or a catch, in which a
    structure opens two deep or more. An operator in a condition is a
    logical operator in the head of an if, an else if or a loop.

    Where lizard 1.26.1's brace counter misreads a token, the counter is fed
    what the token is (`Feed`): so these figures, cognitive complexity
    among them, read some code lower than lizard's -Ecognitive does."""

    def __call__(self, tokens, reader):
        counter = _counter_for(reader)
        tracked = counter.profile.nesting
        feed = counter.process
        if tracked:
            watch(counter)
            if not isinstance(counter, _IndentCounter):
                feed = Feed(counter, reader)
        for token in tokens:
            if token == "return":
                reader.context.current_function.afk_returns += 1
            feed(token)
            yield token
        reader.context.fileinfo.afk_tracked = tracked


class Feed(object):
    """What a brace counter is given for each token, corrected where lizard
    1.26.1 misreads one, each seen in afk's own code (AFK-10364's replay):
    - a template literal's `${` and the `}` that closes it are a bracket
      pair, never a block, whose `}` would close the structures around it;
    - a keyword after `.` or `?.` is a property (`.catch(`), never a structure;
    - a bracket a nested function's tokens closed, as an arrow's expression
      body closes the call it is an argument of, is closed in the function
      around it too, and a `;` that ended the nested function ends the
      braceless body around it;
    - a `,` ends a ternary opened at its own depth, so sibling ternaries in
      an argument list or an object literal don't nest.
    What lizard's TSX tokenizer misreads before any counter is fed, so that
    a function runs on past its end (a quote in JSX text, a comment before
    an element, a closing tag of a dotted name with a `_`), is corrected
    where it tokenizes: `watching_tsx_tokens`, `reading_past_comments` and
    `texts_quoted` (AFK-11802)."""

    def __init__(self, counter, reader):
        self.counter = counter
        self.context = reader.context
        self.braces = []
        self.prev = None
        self.prev_function = None
        # Brackets open across every function, and where each function's own count of them started.
        self.depth = 0
        self.based = {}

    def __call__(self, token):
        counter = self.counter
        function = self.context.current_function
        if function is not self.prev_function and function in counter.states:
            state = counter.states[function]
            state.pdepth = max(0, self.depth - self.based.get(function, 0))
            if self.prev == ";":
                counter.process(";")
        self.based.setdefault(function, self.depth)
        self.prev, self.prev_function = token, function
        if token in ("(", "[", "${"):
            self.depth += 1
        elif token in (")", "]") or (token == "}" and self.braces and self.braces[-1] == "${"):
            self.depth = max(0, self.depth - 1)
        if token == "${":
            self.braces.append("${")
            counter.process("(")
        elif token == "{":
            self.braces.append("{")
            counter.process(token)
        elif token == "}" and self.braces and self.braces.pop() == "${":
            counter.process(")")
        elif token[:1].isalpha() and counter.state is not None and counter.state.prev in (".", "?."):
            counter.process("_property")
        else:
            counter.process(token)
            if token == ",":
                state = counter.state
                frames = state.frames
                while frames and frames[-1].kind == "ternary" and frames[-1].pdepth == state.pdepth \
                        and frames[-1].depth == state.depth:
                    frames.pop()


def watch(counter):
    push = counter._push
    operator = counter._logical_operator
    indent = isinstance(counter, _IndentCounter)

    def pushed(kind, *rest):
        frame = push(kind, *rest)
        if frame is not None:
            # A head's count is the frame's own: a frame made where a freed one was mustn't take its count.
            counter.function.__dict__.setdefault("afk_heads", {})[id(frame)] = 0
        opened(counter, kind)
        if indent:
            counter.function.afk_condition = 0 if kind in CONDITIONS else None
        return frame

    def logical(token):
        counted(counter, indent)
        operator(token)

    counter._push = pushed
    counter._logical_operator = logical
    if indent:
        process = counter._process

        def processed(token):
            function = counter.function
            state = counter.state
            if getattr(function, "afk_condition", None) is not None and not state.pdepth and \
                    (token == ":" or state.line not in (None, counter.context.current_line)):
                function.afk_condition = None
            process(token)

        counter._process = processed


def opened(counter, kind):
    if kind in EXPRESSIONS:
        return
    function = counter.function
    depth = sum(1 for f in counter.state.frames if f.kind not in EXPRESSIONS)
    function.afk_nesting = max(function.afk_nesting, depth)
    chunks = function.__dict__.setdefault("afk_chunks", [])
    if depth == 1 and (kind not in CONTINUATIONS or not chunks):
        chunks.append(1)
    elif chunks:
        chunks[-1] = max(chunks[-1], depth)
    function.afk_bumps = sum(1 for deepest in chunks if deepest >= 2)


def counted(counter, indent):
    function = counter.function
    if indent:
        if getattr(function, "afk_condition", None) is None:
            return
        function.afk_condition += 1
        function.afk_operators = max(function.afk_operators, function.afk_condition)
        return
    top = counter._top_structure()
    if top is None or top.kind not in CONDITIONS or top.phase not in HEADS:
        return
    ops = function.__dict__.setdefault("afk_heads", {})
    ops[id(top)] = ops.get(id(top), 0) + 1
    function.afk_operators = max(function.afk_operators, ops[id(top)])


TEST_FILE = re.compile(
    r"(^|/)(tests?|__tests__|spec|specs)/"
    r"|\.(test|spec)\.[^/.]+$|_(test|spec)\.[^/.]+$|(^|/)test_[^/]+\.py$|Tests?\.(java|kt|cs|swift|scala|groovy)$")
ASSERTION = re.compile(
    r"^(await\s+)?(expect\w*\s*[(.]|assert\w*\b|self\.assert\w*\b|XCTAssert\w*\b|[A-Za-z_]\w*\.(assert\w*|expect|should)\b|require\.\w+\s*\()")


def assertion_runs(path, text):
    """The lengths of a test file's runs of two or more asserts in a row,
    each assert a statement however many lines it spans."""
    if not TEST_FILE.search(path):
        return []
    runs, run, open_brackets, continuing = [], 0, 0, False
    for line in text.splitlines():
        stripped = line.strip()
        if continuing or (stripped.startswith(".") and run):
            open_brackets += stripped.count("(") + stripped.count("[") - stripped.count(")") - stripped.count("]")
            continuing = open_brackets > 0
            continue
        if ASSERTION.match(stripped):
            run += 1
            open_brackets = stripped.count("(") + stripped.count("[") - stripped.count(")") - stripped.count("]")
            continuing = open_brackets > 0
            continue
        if run >= 2:
            runs.append(run)
        run = 0
    if run >= 2:
        runs.append(run)
    return runs


def reader_for(path):
    """lizard's reader for a path, by its extension alone, so no other part
    of a name a branch chose reaches lizard's matching."""
    ext = path.rsplit(".", 1)[-1] if "." in path.rsplit("/", 1)[-1] else ""
    return get_reader_for("file." + ALIASES.get(ext, ext)) if ext else None


def arguments(function, language):
    """A function's arguments, less a Python method's `self` or `cls`, which
    no caller passes."""
    count = function.parameter_count
    if language == "python" and function.parameters[:1] in (["self"], ["cls"]):
        count -= 1
    return count


def counting_defaults():
    """Have lizard 1.26.1's JavaScript and TypeScript readers note on each
    function the branches they add for its parameters' default values, at
    the two places they add them, so its complexity can leave them out."""
    read_parameter = JavaScriptBindingsMixin._read_parameter_binding
    push_arrow = JavaScriptBindingsMixin._push_arrow_function

    def read_parameter_noting(self, token):
        function = self.context.current_function
        before = function.cyclomatic_complexity
        result = read_parameter(self, token)
        function.afk_defaults += max(0, function.cyclomatic_complexity - before)
        return result

    def push_arrow_noting(self):
        pending = self._pending_bindings
        started = self.started_function
        result = push_arrow(self)
        if pending and not started:
            self.context.current_function.afk_defaults += pending.defaults
        return result

    JavaScriptBindingsMixin._read_parameter_binding = read_parameter_noting
    JavaScriptBindingsMixin._push_arrow_function = push_arrow_noting


counting_defaults()


def complexity(function):
    """A function's cyclomatic complexity, less the one lizard 1.26.1's
    JavaScript and TypeScript readers add for each parameter with a default
    value, which is no branch of its body (AFK-10364's replay)."""
    return max(1, function.cyclomatic_complexity - function.afk_defaults)


def constructor(function):
    parts = function.name.split("::")
    return parts[-1] in CONSTRUCTORS or (len(parts) > 1 and parts[-1] == parts[-2])


def split(tokens, reader):
    """The tokens of a template literal's `${ }` expression, which lizard
    1.26.1's JavaScript and TypeScript readers hand on as one token, each
    on its own, a template inside it too: so lizard reads what the
    expression holds as it reads the same code outside a template, an
    arrow a function of its own, and every counter after it reads each
    ternary and `&&` (AFK-10593)."""
    after = False
    for token in tokens:
        if after and token not in ("}", "${") and token[:1] != "`":
            pieces = list(reader.generate_tokens(token))
            if len(pieces) > 1:
                for piece in split(iter(pieces), reader):
                    yield piece
                after = False
                continue
        after = token == "${"
        yield token


def reading_templates():
    """Have lizard 1.26.1's TypeScript state machine, which skips a
    template literal to its closing backtick, read each `${ }` in it as a
    bracketed group, as it reads a JSX child's braces: an arrow written in
    one is a function of its own rather than its branches counting in the
    function around it (AFK-10593)."""
    template = TypeScriptStates._state_template_literal

    def template_reading(self, token):
        if token != "${":
            return template(self, token)
        group = self.__class__(self.context)
        group._call_group = True
        saved = self.saved_state
        # Back in the template, the state to return to is what it was: lizard's own states end on it.
        self.sub_state(group, lambda: setattr(self, "saved_state", saved))

    TypeScriptStates._state_template_literal = template_reading


reading_templates()


class _Quoted(Exception):
    """A quote met in JSX text, at its place in the source where that was
    kept."""

    def __init__(self, at):
        Exception.__init__(self, at)
        self.at = at


class _Watch(object):
    """While a TSX file is read: whether a quote in JSX text stops the
    reading, and whether each token's place is kept, as the token lizard
    1.26.1's TSX tokenizer is handed at each depth of its reading and where
    it starts."""

    def __init__(self):
        self.quotes = False
        self.places = False
        self.spans = []
        # While the tokenizer alone reads a source to mend it: the places of the quotes met in its text.
        self.mended = None


WATCH = _Watch()
QUOTES = ("'", '"', "`")
# A closing tag whose dotted name has a `_` or `$` in a part (`</MENU_PARTS.Item>`), one token.
CLOSING_TAG = r"|(?:<\/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+>)"


def templates_from(source, pos):
    """lizard 1.26.1's `_template_spans` of `source`, from `pos` on."""
    while True:
        match = javascript_templates._TEMPLATE_START.search(source, pos)
        if match is None:
            return
        pos = match.end()
        if match.group() == "`":
            end, expressions = javascript_templates._template_end(source, match.start())
            yield match.start(), end, expressions
            pos = end


def template_arguments(addition="", token_class=None, split=True, macros=True):
    """What lizard 1.26.1's `template_tokens` takes beside its source, with its defaults."""
    return addition, token_class, split, macros


def read_from(source, pos, *rest, **named):
    """The tokens lizard 1.26.1's `template_tokens` reads in `source` from
    `pos` on, given what else it takes: a reading resumed mid-source, which
    reads only what lies ahead of it, so a source is read once however
    often it resumes (`texts_quoted`)."""
    addition, token_class, split, macros = template_arguments(*rest, **named)
    pattern = compiled_token_pattern(addition)
    for start, end, expressions in templates_from(source, pos) if "`" in source else ():
        yield from tokens_in_span(pattern, source, pos, start, token_class, macros)
        splits = split and expressions is not None
        if splits and token_class is None:
            yield from javascript_templates._split_template(source, start, end, expressions)
        elif token_class is None:
            yield source[start:end]
        else:
            yield from javascript_templates._converted_template(source, start, end, token_class, split)
        pos = end
    yield from tokens_in_span(pattern, source, pos, len(source), token_class, macros)


def watching_tsx_tokens():
    """Have the TSX tokenizer's raw tokens read a closing tag of a dotted
    name with a `_` in it as one, as lizard 1.26.1's pattern reads one
    without: read as `<`, `/` and the rest, the element never closed, nor
    the elements around it, so all after them read as text (AFK-11802).

    And, as `WATCH` says, have a quote handed to the tokenizer in an
    element's text stop the reading, and those tokens, which cover the
    source end to end, carry their place (`texts_quoted`). A source read
    on its own while a token is (a template's `${ }`) is no part of the
    file's run of tokens, and is read unwatched."""
    raw = tsx.template_tokens
    call = TSXTokenizer.__call__

    def aside(source):
        spans = WATCH.spans
        return bool(WATCH.quotes and spans) and not spans[-1][1].endswith(source)

    def tokens(source, addition="", *rest, **named):
        if aside(source):
            return unwatched(source, CLOSING_TAG + addition, *rest, **named)
        if WATCH.places:
            return placed(source, CLOSING_TAG + addition, *rest, **named)
        return raw(source, CLOSING_TAG + addition, *rest, **named)

    def unwatched(*args, **named):
        quotes, WATCH.quotes = WATCH.quotes, False
        places, WATCH.places = WATCH.places, False
        try:
            yield from raw(*args, **named)
        finally:
            WATCH.quotes, WATCH.places = quotes, places

    def placed(source, *rest, **named):
        spans = WATCH.spans
        # A token read again (the TSX reader's `//` in text) is the end of the token it was part of.
        start = spans[-1][0] + len(spans[-1][1]) - len(source) if spans else 0
        span = [start, ""]
        spans.append(span)
        try:
            tokens = raw(source, *rest, **named)
            while tokens:
                mended = len(WATCH.mended) if WATCH.mended is not None else 0
                for token in tokens:
                    span[0] += len(span[1])
                    span[1] = token
                    yield token
                    if WATCH.mended is not None and len(WATCH.mended) > mended:
                        # The quote at this token, made a ’: read on from it, as a reading of the mended source would.
                        span[1] = ""
                        tokens = itertools.chain(("’",), read_from(source, span[0] - start + 1, *rest, **named))
                        break
                else:
                    tokens = None
        finally:
            spans.pop()

    def quoted(tokenizer, token):
        return WATCH.quotes and token[:1] in QUOTES and tokenizer.in_element_text()

    def calling(self, token):
        if quoted(self, token):
            if WATCH.mended is None:
                raise _Quoted(WATCH.spans[-1][0] if WATCH.places else None)
            WATCH.mended.append(WATCH.spans[-1][0])
            return ()
        return call(self, token)

    tsx.template_tokens = tokens
    TSXTokenizer.__call__ = calling


watching_tsx_tokens()


def reading_past_comments():
    """Have lizard 1.26.1's TSX tokenizer, which reads a `<` as opening an
    element only after a token an expression can follow (`(`, `?`, `&&`),
    read past a comment to the token before it: a comment between `(` and
    an element made the element code, and its text with it, whose quotes
    open strings and whose brackets count (AFK-11802)."""
    process = TSXTokenizer.process_token

    def past(self, token):
        previous = self._previous
        yield from process(self, token)
        self._previous = previous

    def processing(self, token):
        return past(self, token) if token[:2] in ("//", "/*") else process(self, token)

    TSXTokenizer.process_token = processing


reading_past_comments()


def texts_quoted(read, code):
    """`read` of the source, its TSX text's quotes each made a ’ first:
    lizard 1.26.1 reads JSX text with the token pattern it reads code
    with, so a quote there opens a string, which runs to the next quote of
    its kind: an apostrophe in a sentence swallows the code up to the next
    one, the brace that ends its function among it, and the function runs
    on, mostly to the file's end, holding every function after it
    (AFK-11802). The tokenizer learns it is in text only once the pattern
    has read the string. So a reading stops at a quote met in text, and
    the tokenizer alone reads the source once, keeping each token's place:
    at each quote it meets in text it drops the string the pattern read,
    and reads on from the quote made a ’, as what follows a misread one is
    no telling, so the source is read once however many quotes it holds,
    before `read` reads it, mended, whole. A ’ for a quote leaves every
    line its number."""
    WATCH.quotes = True
    try:
        try:
            return read(code)
        except _Quoted:
            pass
        WATCH.places = True
        WATCH.spans = []
        WATCH.mended = []
        for _ in TSXReader.generate_tokens(code):
            pass
        mended = list(code)
        for at in WATCH.mended:
            # A place that holds no quote is left as it stands.
            if mended[at] in QUOTES:
                mended[at] = "’"
        code = "".join(mended)
    finally:
        WATCH.quotes = WATCH.places = False
        WATCH.spans = []
        WATCH.mended = None
    return read(code)


def analyze(path, code, extensions):
    """lizard's own analysis of one file, with afk's processors (from
    `extensions`, made anew for each reading of it): a RecursionError is
    the file's error rather than a reading cut short."""
    def analyzed(code):
        context = FileInfoBuilder(path)
        reader = reader_for(path)(context)
        tokens = reader.generate_tokens(code)
        if isinstance(reader, TypeScriptReader):
            tokens = split(tokens, reader)
        for processor in [preprocessing, comments, line_counter, token_counter, condition_counter] + extensions():
            tokens = processor(tokens, reader)
        for _ in reader(tokens, reader):
            pass
        return context.fileinfo

    return texts_quoted(analyzed, code) if issubclass(reader_for(path), TSXReader) else analyzed(code)


def blank(value, tracked):
    return value if tracked else ""


# A line of brackets alone, which every function has and none is known by.
BRACKETS = re.compile(r"^[\s{}()\[\];,]*$")


# A line ending in one of these goes on into the next: a list of arguments or items, however it is wrapped.
GOES_ON = (",", "(", "[")


# A comma before a closing bracket, which wrapping a list anew adds or takes away.
TRAILING_COMMA = re.compile(r",([)\]}])")


def digest(text):
    return hashlib.sha256(TRAILING_COMMA.sub(r"\1", text).encode("utf-8")).hexdigest()[:12]


def own_lines(functions, code):
    """Each function's own lines, as the digests of their text with its
    whitespace taken out, space-separated: a line belongs to the innermost
    function around it, as lizard's figures leave a nested function's lines
    to that function, and the line a nested function starts on to the
    function around it too; a line ending in a comma or an open bracket is
    read with the next, so a signature or a call wrapped anew reads as it
    was, a trailing comma aside; and blank or bracket-only lines are left out. The hub pairs a
    function a change moved or renamed by them (AFK-10594)."""
    lines = code.splitlines()
    owner = {}
    numbers = [set() for _ in functions]
    for i, f in sorted(enumerate(functions), key=lambda p: p[1].start_line - p[1].end_line):
        if f.start_line in owner:
            numbers[owner[f.start_line]].add(f.start_line)
        for n in range(f.start_line, f.end_line + 1):
            owner[n] = i
    for n, i in owner.items():
        numbers[i].add(n)
    return [" ".join(digests_of(lines, sorted(ns))) for ns in numbers]


def digests_of(lines, numbers):
    """The digests of the lines numbered, wrapped lines read as one."""
    out = []
    held = ""
    for n in numbers:
        text = held + ("".join(lines[n - 1].split()) if n <= len(lines) else "")
        held = text if text.endswith(GOES_ON) else ""
        if not held and not BRACKETS.match(text):
            out.append(digest(text))
    if held:
        out.append(digest(held))
    return out


class Reading:
    """What a reading reads with: the directory holding the sides, and
    whether it finds duplicates and gives each function its lines' digests."""

    def __init__(self, root, duplicates, digests):
        self.root = root
        self.duplicates = duplicates
        self.digests = digests

    def extensions(self):
        return [Measures()] + ([Duplicates()] if self.duplicates else [])

    def own_lines(self, functions, code):
        return own_lines(functions, code) if self.digests else [""] * len(functions)


def read(reading, side, path, rows):
    root = reading.root
    if reader_for(path) is None:
        rows.append(("unread", side, path))
        return None
    full = os.path.realpath(os.path.join(root, side, path))
    if not full.startswith(os.path.realpath(os.path.join(root, side)) + os.sep):
        rows.append(("error", side, path, "its path leaves its side's directory"))
        return None
    with open(full, "rb") as f:
        raw = f.read()
    try:
        code = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        rows.append(("error", side, path, "not UTF-8"))
        return None
    try:
        info = analyze(path, code, reading.extensions)
    except RecursionError:
        rows.append(("error", side, path, "lizard ran out of stack reading it"))
        return None
    functions = info.function_list
    tracked = getattr(info, "afk_tracked", False)
    language = reader_for(path).language_names[0]
    runs = assertion_runs(path, code)
    mean = sum(complexity(f) for f in functions) / len(functions) if functions else 0
    rows.append(("file", side, path, language, info.nloc, len(functions),
                 "%.4f" % mean,
                 sum(f.cognitive_complexity for f in functions), " ".join(str(r) for r in runs)))
    for f, lines in zip(functions, reading.own_lines(functions, code)):
        rows.append(("function", side, path, f.name, f.start_line, f.end_line, f.nloc,
                     complexity(f), f.cognitive_complexity, arguments(f, language),
                     blank(f.afk_nesting, tracked), blank(f.afk_bumps, tracked),
                     blank(f.afk_operators, tracked), f.afk_returns, 1 if constructor(f) else 0, lines))
    return info


# A line that only brings a name in, or only closes or opens a bracket: a block of nothing else repeats by its shape alone.
IMPORTING = re.compile(r"^\s*((import|export|from|#include|#import|using|use|require|package|library|part)\b.*|[\s{}()\[\];,]*)$")


# Words kept as they are when a block's shape is read: control flow and constants, never a name.
KEYWORDS = frozenset((
    "if", "else", "elif", "for", "while", "do", "switch", "case", "default", "break", "continue", "return",
    "function", "def", "class", "new", "try", "catch", "except", "finally", "throw", "raise", "await",
    "async", "yield", "in", "of", "not", "and", "or", "is", "None", "True", "False", "null", "undefined",
    "true", "false", "this", "self", "const", "let", "var", "with", "lambda", "typeof", "instanceof"))


def shape(path, text):
    """A block's code with every name made alike and its constants kept:
    two copies whose names differ read the same, and two rows of a table,
    alike in shape but not in data, don't."""
    reader = reader_for(path)(FileInfoBuilder(path))
    out = []
    for token in reader.generate_tokens(text):
        if token.isspace() or reader.get_comment_from_token(token) is not None:
            continue
        named = token[:1].isalpha() or token[:1] in ("_", "$")
        out.append("_" if named and token not in KEYWORDS else token)
    return " ".join(out)


def duplicates(root, side, infos, rows):
    """lizard's duplicate finder over a side's files, each group kept to
    the blocks of its most common shape where two or more share it, so a
    block is reported only beside a copy of it, its names aside."""
    finder = Duplicates()
    for _ in finder.cross_file_process(iter(infos)):
        pass
    texts = {}
    for group, snippets in enumerate(finder.get_duplicates(min_duplicate_tokens=DUPLICATE_TOKENS)):
        shaped = []
        for s in snippets:
            if s.file_name not in texts:
                with open(os.path.join(root, side, s.file_name), "rb") as f:
                    texts[s.file_name] = f.read().decode("utf-8-sig").splitlines()
            lines = texts[s.file_name][s.start_line - 1:s.end_line]
            if all(IMPORTING.match(line) for line in lines):
                continue
            shaped.append((s, hashlib.sha256(shape(s.file_name, "\n".join(lines)).encode("utf-8")).hexdigest()[:16]))
        counts = {}
        for _, d in shaped:
            counts[d] = counts.get(d, 0) + 1
        common = max(counts.items(), key=lambda kv: kv[1], default=(None, 0))
        if common[1] < 2:
            continue
        for s, d in shaped:
            if d == common[0]:
                rows.append(("duplicate", side, group, s.file_name, s.start_line, s.end_line, d))


def listed(path):
    with open(path, "rb") as f:
        parts = f.read().decode("utf-8").split("\0")
    if parts and parts[-1] == "":
        parts.pop()
    if len(parts) % 2 or any(side not in SIDES for side in parts[0::2]):
        raise ValueError("the list isn't side and path pairs")
    return list(zip(parts[0::2], parts[1::2]))


def main(argv):
    if len(argv) < 3:
        sys.stderr.write("usage: python3 -I code_health.py LIST REPORT [--duplicates] [--digests]\n")
        return 3
    try:
        files = listed(argv[1])
    except (OSError, ValueError) as e:
        sys.stderr.write("couldn't read the list %s: %s\n" % (argv[1], e))
        return 3
    reading = Reading(os.path.dirname(os.path.abspath(argv[1])), "--duplicates" in argv[3:], "--digests" in argv[3:])
    rows = []
    for side in SIDES:
        infos = []
        for s, path in files:
            if s != side:
                continue
            info = read(reading, side, path, rows)
            if info is not None and reading.duplicates:
                info.hash_nodes = getattr(info, "hash_nodes", [])
                infos.append(info)
        if reading.duplicates and infos:
            duplicates(reading.root, side, infos, rows)
    try:
        with open(argv[2], "w", encoding="utf-8", newline="") as out:
            writer = csv.writer(out, quoting=csv.QUOTE_ALL, lineterminator="\n")
            writer.writerows(rows)
            writer.writerow(("end", len(rows)))
    except OSError as e:
        sys.stderr.write("couldn't write the report %s: %s\n" % (argv[2], e))
        return 3
    sys.stderr.write("read %d files into %d rows\n" % (len(files), len(rows)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
