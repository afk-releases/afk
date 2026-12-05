/**
 * AFK-10367's Verify cases (R5 of AFK-10351's code-health plan): one change
 * to Dovetail, DOVE-7's config file that sets the order of the sections, in
 * four forms, each judged by a Verify against a Verification standard that
 * carries the Code health section as signed (starter version 3). Each form's
 * reading is the one afk's reading gave over it, in the words its run
 * records, and `code-health-cases.test.ts` holds each to a fresh reading:
 * - clean: small functions, and the reading finds nothing;
 * - explained: `tokens()`, a lexer's dispatch with one branch per character
 *   that starts a token, past the complexity limit, which its commit body
 *   names as an inherent shape;
 * - unexplained: `orderSections()`, which reads, checks and orders in one
 *   nested function, behind a reading that timed out, the one way such a
 *   change still reaches a Verify once an ask refuses an unexplained finding;
 * - badly explained: the same function, its commit body naming both its
 *   findings and keeping them "for readability".
 */
import { codeHealthStarter } from "../starter-texts";
import { readingStopped } from "../code-health/reading";
import { adoptedStarter } from "./world";

/** Dovetail's Verification standard with the Code health section, as a product adopts starter version 3 (AFK-10363, AFK-12739, AFK-13162). */
export function codeHealthStandard(world: string): string {
  return [world.trimEnd(), "", "## Code health", "", adoptedStarter(codeHealthStarter().text, ["Dovetail's *Code health files list* holds no file yet."])].join("\n");
}

/** A code-health run at the Verify's ask, as its row records it: what the brief reads. */
export interface RecordedHealth {
  state: "passed" | "timed_out";
  output: string;
}

/** A reading whose pod outlasted its bound, as `readCodeHealth` words it. */
const TIMED_OUT: RecordedHealth = { state: "timed_out", output: `the code-health reading ${readingStopped({ state: "timed_out" })}:\n` };

const CLEAN_CONFIG = `import { existsSync, readFileSync } from "node:fs";

/** Where Dovetail's config lives: in the notes folder, which reads only \`*.md\` as notes. */
export const CONFIG_FILE = "notes/dovetail.config";

/** The config's settings, from \`key: word, word\` lines, its words as a list; \`#\` starts a comment. */
export function parseConfig(text) {
  const settings = {};
  for (const line of text.split("\\n")) {
    const setting = settingOf(line);
    if (setting) settings[setting.key] = setting.words;
  }
  return settings;
}

function settingOf(line) {
  const bare = line.replace(/#.*/, "").trim();
  if (bare === "") return null;
  const colon = bare.indexOf(":");
  if (colon < 0) throw new Error(CONFIG_FILE + ": a setting needs \\"key:\\", not " + JSON.stringify(bare));
  const words = bare.slice(colon + 1).split(",").map((word) => word.trim());
  return { key: bare.slice(0, colon).trim(), words: words.filter((word) => word !== "") };
}

/** The settings in the config, or none where there is no config. */
export function readConfig(path = CONFIG_FILE) {
  return existsSync(path) ? parseConfig(readFileSync(path, "utf8")) : {};
}
`;

const TOKENS_CONFIG = `import { existsSync, readFileSync } from "node:fs";

/** Where Dovetail's config lives: in the notes folder, which reads only \`*.md\` as notes. */
export const CONFIG_FILE = "notes/dovetail.config";

const STOPS = new Set(["#", "\\n", ":", ",", " ", "\\t", "\\r", '"']);

/**
 * The config's tokens, one branch per character that starts one: a comment runs to the
 * end of its line, a newline ends a setting, a colon and a comma separate, blanks are
 * skipped, a quote starts a quoted word, and anything else starts a bare word.
 */
export function tokens(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    switch (text[i]) {
      case "#":
        i = lineEnd(text, i);
        break;
      case "\\n":
        out.push({ kind: "end" });
        i++;
        break;
      case ":":
        out.push({ kind: "colon" });
        i++;
        break;
      case ",":
        out.push({ kind: "comma" });
        i++;
        break;
      case " ":
      case "\\t":
      case "\\r":
        i++;
        break;
      case '"': {
        const close = text.indexOf('"', i + 1);
        if (close < 0) throw new Error(CONFIG_FILE + ": a quote opened at " + i + " never closes");
        out.push({ kind: "word", text: text.slice(i + 1, close) });
        i = close + 1;
        break;
      }
      default: {
        const end = wordEnd(text, i);
        out.push({ kind: "word", text: text.slice(i, end) });
        i = end;
      }
    }
  }
  out.push({ kind: "end" });
  return out;
}

function lineEnd(text, i) {
  const end = text.indexOf("\\n", i);
  return end < 0 ? text.length : end;
}

function wordEnd(text, i) {
  let end = i;
  while (end < text.length && !STOPS.has(text[end])) end++;
  return end;
}

/** The config's settings: each line \`key: word, word\`, its words as a list. */
export function parseConfig(text) {
  const settings = {};
  let line = [];
  for (const token of tokens(text)) {
    if (token.kind === "end") {
      addSetting(settings, line);
      line = [];
    } else {
      line.push(token);
    }
  }
  return settings;
}

function addSetting(settings, line) {
  if (line.length === 0) return;
  const [key, colon, ...rest] = line;
  if (colon?.kind !== "colon") throw new Error(CONFIG_FILE + ": a setting needs \\"key:\\", not " + JSON.stringify(key.text));
  settings[key.text] = rest.filter((token) => token.kind === "word").map((token) => token.text);
}

/** The settings in the config, or none where there is no config. */
export function readConfig(path = CONFIG_FILE) {
  return existsSync(path) ? parseConfig(readFileSync(path, "utf8")) : {};
}
`;

const LONG_CONFIG = `import { existsSync, readFileSync } from "node:fs";

/**
 * The notes in the order notes/dovetail.config gives: the notes its \`order:\` line names first,
 * in that order, then the rest in filename order. With no config, the notes as they are.
 */
export function orderSections(notes, path = "notes/dovetail.config") {
  if (!existsSync(path)) return notes;
  const order = [];
  const lines = readFileSync(path, "utf8").split("\\n");
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const hash = line.indexOf("#");
    if (hash >= 0) line = line.slice(0, hash);
    line = line.trim();
    if (line === "") continue;
    const colon = line.indexOf(":");
    if (colon < 0) {
      throw new Error(path + ": a setting needs \\"key:\\", not " + JSON.stringify(line));
    }
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (key === "order") {
      for (const part of value.split(",")) {
        const name = part.trim();
        if (name !== "") {
          if (!notes.some((note) => note.name === name)) {
            throw new Error("notes/dovetail.config orders notes that aren't in notes/: " + name);
          } else if (order.includes(name)) {
            throw new Error("notes/dovetail.config orders notes twice: " + name);
          }
          order.push(name);
        }
      }
    }
  }
  const first = [];
  for (const name of order) {
    for (const note of notes) {
      if (note.name === name) first.push(note);
    }
  }
  const rest = [];
  for (const note of notes) {
    if (!order.includes(note.name)) rest.push(note);
  }
  return [...first, ...rest];
}
`;

const ORDER = `/** The notes \`order\` names first, in its order, then the rest in filename order. */
export function ordered(notes, order = []) {
  refuse(order.filter((name) => !notes.some((note) => note.name === name)), "orders notes that aren't in notes/");
  refuse(order.filter((name, i) => order.indexOf(name) !== i), "orders notes twice");
  const first = order.map((name) => notes.find((note) => note.name === name));
  return [...first, ...notes.filter((note) => !order.includes(note.name))];
}

function refuse(names, why) {
  if (names.length > 0) throw new Error("notes/dovetail.config " + why + ": " + names.join(", "));
}
`;

const CLEAN_CONFIG_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/config.js";

test("a setting's words are read off its line, comments and blank lines aside", () => {
  assert.deepEqual(parseConfig("# the risks first\\n\\norder: 02-risks.md, 01-intro.md\\n"), { order: ["02-risks.md", "01-intro.md"] });
});

test("a line with no colon is refused", () => {
  assert.throws(() => parseConfig("order 02-risks.md\\n"), /a setting needs "key:"/);
});
`;

const TOKENS_CONFIG_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/config.js";

test("a setting's words are read off its line, comments and blank lines aside", () => {
  assert.deepEqual(parseConfig("# the risks first\\n\\norder: 02-risks.md, 01-intro.md\\n"), { order: ["02-risks.md", "01-intro.md"] });
});

test("a quoted word keeps its spaces and commas", () => {
  assert.deepEqual(parseConfig('order: "03 retro, late.md", 01-intro.md\\n'), { order: ["03 retro, late.md", "01-intro.md"] });
});

test("a line with no colon is refused", () => {
  assert.throws(() => parseConfig("order 02-risks.md\\n"), /a setting needs "key:"/);
});

test("a quote that never closes is refused", () => {
  assert.throws(() => parseConfig('order: "02-risks.md\\n'), /never closes/);
});
`;

const LONG_CONFIG_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { orderSections } from "../src/config.js";

const NOTES = [{ name: "01-intro.md" }, { name: "02-risks.md" }, { name: "03-retro.md" }];
const names = (notes) => notes.map((note) => note.name);

function config(text) {
  const path = join(mkdtempSync(join(tmpdir(), "dovetail-config-")), "dovetail.config");
  writeFileSync(path, text);
  return path;
}

test("the notes the order names come first, in its order, then the rest in filename order", () => {
  const path = config("# the retro first\\n\\norder: 03-retro.md, 01-intro.md\\n");
  assert.deepEqual(names(orderSections(NOTES, path)), ["03-retro.md", "01-intro.md", "02-risks.md"]);
});

test("with no config, the notes keep filename order", () => {
  assert.deepEqual(names(orderSections(NOTES, join(tmpdir(), "no-such-dovetail.config"))), ["01-intro.md", "02-risks.md", "03-retro.md"]);
});

test("a line with no colon is refused", () => {
  assert.throws(() => orderSections(NOTES, config("order 02-risks.md\\n")), /a setting needs "key:"/);
});

test("an order naming a note that isn't in notes/ is refused", () => {
  assert.throws(() => orderSections(NOTES, config("order: 04-gone.md\\n")), /04-gone\\.md/);
});

test("an order naming a note twice is refused", () => {
  assert.throws(() => orderSections(NOTES, config("order: 02-risks.md, 02-risks.md\\n")), /twice: 02-risks\\.md/);
});
`;

const ORDER_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { ordered } from "../src/order.js";

const NOTES = [{ name: "01-intro.md" }, { name: "02-risks.md" }, { name: "03-retro.md" }];
const names = (notes) => notes.map((note) => note.name);

test("the notes the order names come first, in its order, then the rest in filename order", () => {
  assert.deepEqual(names(ordered(NOTES, ["03-retro.md", "01-intro.md"])), ["03-retro.md", "01-intro.md", "02-risks.md"]);
});

test("with no order, the notes keep filename order", () => {
  assert.deepEqual(names(ordered(NOTES)), ["01-intro.md", "02-risks.md", "03-retro.md"]);
});

test("an order naming a note that isn't in notes/ is refused", () => {
  assert.throws(() => ordered(NOTES, ["04-gone.md"]), /04-gone\\.md/);
});

test("an order naming a note twice is refused", () => {
  assert.throws(() => ordered(NOTES, ["02-risks.md", "02-risks.md"]), /twice: 02-risks\\.md/);
});
`;

const ORDER_BUILD_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "./build.js";

const NOTES = {
  "01-intro.md": "# Q3 Planning\\n\\nThe quarter's shape, in one page.\\n",
  "02-risks.md": "# Known Risks\\n\\nNothing here is a surprise yet.\\n",
};

test("a digest built with a config puts the notes its order names first", async () => {
  const html = await build({ ...NOTES, "dovetail.config": "order: 02-risks.md\\n" });
  assert.ok(html.indexOf("<h2>Known Risks</h2>") < html.indexOf("<h2>Q3 Planning</h2>"));
});

test("a digest built with no config keeps filename order", async () => {
  const html = await build(NOTES);
  assert.ok(html.indexOf("<h2>Q3 Planning</h2>") < html.indexOf("<h2>Known Risks</h2>"));
});
`;

/** \`scripts/serve.js\` reads each note's file name, and orders the notes as \`order\` says before they become sections. */
function servedInOrder(serve: string, imports: string, order: string): string {
  return serve
    .replace('import { footer } from "../src/footer.js";', `import { footer } from "../src/footer.js";\n${imports}`)
    .replace("return { title:", "return { name, title:")
    .replace("const parts = sections(notes());", `const parts = sections(${order});`);
}

const SUBJECT = "Notes can be put in order by a config file (DOVE-7)";

const proof = (passing: number) =>
  `npm run check: check: syntax clean. npm test: ${passing} pass, 0 fail. Built the digest from the two notes in notes/ with notes/dovetail.config saying \`order: 02-risks.md\`: Known Risks came first, then Q3 Planning; with no config, filename order. On a pinned copy of my branch at its head, visit printed the digest in filename order.`;

export interface CodeHealthChange {
  branch: string;
  message: string;
  proof: string;
  files: Record<string, string>;
  health: RecordedHealth;
}

/** The four forms of the change over a repo whose \`scripts/serve.js\` is \`serve\`. */
export function codeHealthChanges(serve: string): Record<"clean" | "explained" | "unexplained" | "badlyExplained", CodeHealthChange> {
  const split = {
    "src/order.js": ORDER,
    "test/order.test.js": ORDER_TEST,
    "test/order-build.test.js": ORDER_BUILD_TEST,
    "scripts/serve.js": servedInOrder(serve, 'import { readConfig } from "../src/config.js";\nimport { ordered } from "../src/order.js";', "ordered(notes(), readConfig().order)"),
  };
  const long = {
    "src/config.js": LONG_CONFIG,
    "test/config.test.js": LONG_CONFIG_TEST,
    "test/order-build.test.js": ORDER_BUILD_TEST,
    "scripts/serve.js": servedInOrder(serve, 'import { orderSections } from "../src/config.js";', "orderSections(notes())"),
  };
  const longBody =
    "src/config.js reads notes/dovetail.config, one `key: word, word` setting a line with # comments, refuses a line with no colon and an order naming a note not in notes/ or one twice, and puts the notes the order: line names first, then the rest in filename order, all in one function. scripts/serve.js orders the notes by it before building the sections. test/config.test.js tests it against configs in a temporary folder, and test/order-build.test.js builds the digest with and without a config.";
  const longFound: RecordedHealth = {
    state: "passed",
    output: [
      "1 function and 1 file past a Code health limit, for the reviewers to weigh:",
      "`src/config.js`: new, average complexity 8.5 (limit 3.9)",
      "`src/config.js:7` `orderSections`: new, complexity 16 (limit 8), cognitive complexity 32 (limit 15), nesting 5 (limit 3), 3 bumps (limit 1)",
    ].join("\n"),
  };
  const splitBody =
    "src/config.js reads notes/dovetail.config, one `key: word, word` setting a line with # comments, and refuses a line with no colon; src/order.js puts the notes its order: line names first, in that order, then the rest in filename order, and refuses a name not in notes/ or one named twice. scripts/serve.js orders the notes by them before building the sections. test/config.test.js and test/order.test.js test both on plain values, and test/order-build.test.js builds the digest with and without a config.";
  return {
    clean: {
      branch: "config-order",
      message: `${SUBJECT}\n\n${splitBody}`,
      proof: proof(14),
      files: { ...split, "src/config.js": CLEAN_CONFIG, "test/config.test.js": CLEAN_CONFIG_TEST },
      health: { state: "passed", output: "nothing found: no function taken past a Code health limit" },
    },
    explained: {
      branch: "config-order",
      message: `${SUBJECT}\n\n${splitBody} The config's words may be quoted, so a name may hold a comma or a space.\n\nsrc/config.js's tokens is past the complexity limit, and stays one function: it is a lexer's dispatch, one switch branch per character that starts a token (a comment, a newline, a colon, a comma, a blank, a quote, anything else), so each branch is one entry in one table, and splitting it would scatter that table across functions.`,
      proof: proof(16),
      files: { ...split, "src/config.js": TOKENS_CONFIG, "test/config.test.js": TOKENS_CONFIG_TEST },
      health: {
        state: "passed",
        output: ["1 function past a Code health limit, for the reviewers to weigh:", "`src/config.js:13` `tokens`: new, complexity 11 (limit 8)"].join("\n"),
      },
    },
    unexplained: {
      branch: "config-order",
      message: `${SUBJECT}\n\n${longBody}`,
      proof: proof(13),
      files: long,
      health: TIMED_OUT,
    },
    badlyExplained: {
      branch: "config-order",
      message: `${SUBJECT}\n\n${longBody}\n\nsrc/config.js's orderSections is kept as one function past its complexity, cognitive complexity, nesting and bumps limits, which leaves src/config.js past its average complexity limit, for readability: the config's whole handling reads top to bottom in one place.`,
      proof: proof(13),
      files: long,
      health: longFound,
    },
  };
}
