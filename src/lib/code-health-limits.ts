/**
 * The Code health limits (AFK-10363, the code-health plan's R1): for each
 * smell afk's reading measures, the most a function or a file may carry, and
 * the analysers' published defaults it was derived from. The one decider of
 * the limits: the starter text's Limits table is held to `limitsTable()` by
 * `starter-texts.test.ts`, and the reading reads them from here.
 *
 * Each limit protects the reader of the code, and follows from its sources:
 * it is the most that every source run out of the box lets pass, so new code
 * that meets it passes CodeScene's, SonarQube's and Qlty's default gates. A
 * source switched off in its analyser's default profile is recorded and not
 * counted, since no out-of-the-box gate runs it (AFK-10351's answer, 25 Nov
 * 2026). `code-health-limits.test.ts` holds every limit to that rule over the
 * sources below.
 *
 * Where the sources were read, each with its version:
 * - CodeScene: its CodeHealth MCP server MCP-1.5.23 (the GitHub release of
 *   codescene-oss/codehealth-mcp, 20 Nov 2026), whose
 *   `rules_config_list_thresholds` lists each language's defaults with no
 *   token, read 25 Nov 2026 for the 23 languages in `CODESCENE_LANGUAGES`.
 *   Its docs don't say whether a `_warning` value flags the value itself.
 *   CodeScene's 6.1.0 release notes flag "two or more logical operators", and
 *   its output, quoted in public pull requests, flags 2 bumps against a
 *   threshold of 2 and a nesting of 4 against 4. So a `_warning` value is
 *   read as flagging at the value; `max_arguments` flags only past it.
 * - SonarQube: each rule's default in its analysers' source, read 25 Nov
 *   2026, at sonar-java 0f9e027, SonarJS c958dc0 (JavaScript and TypeScript),
 *   sonar-python 9ae0129 and sonar-go f519430, with each rule's place in its
 *   language's Sonar way profile from the same commits; the duplication
 *   minimum from its metric definitions (SonarQube Server docs 2026.5).
 * - Qlty: `qlty-config/default.toml` and `qlty-smells` at qltysh/qlty
 *   b2624ca, read 25 Nov 2026. Every smell there flags at its threshold.
 */

export type Analyser = "CodeScene" | "SonarQube" | "Qlty";

/** The languages CodeScene's thresholds were read for, by the names it gives them. */
export const CODESCENE_LANGUAGES = [
  "Apex", "C", "C#", "C++", "Clojure", "Dart", "Elixir", "Erlang", "Go", "Groovy", "Java", "JavaScript",
  "Kotlin", "Objective-C", "PHP", "Perl", "PowerShell", "Python", "Ruby", "Rust", "Scala", "Swift", "TypeScript",
] as const;

/** The languages SonarQube's rule defaults were read for. */
export const SONAR_LANGUAGES = ["Java", "JavaScript", "TypeScript", "Python", "Go"] as const;

const CODESCENE_READ = "CodeHealth MCP server MCP-1.5.23, rules_config_list_thresholds, read 25 Nov 2026";
const SONAR_READ = "sonar-java 0f9e027, SonarJS c958dc0, sonar-python 9ae0129, sonar-go f519430, read 25 Nov 2026";
const QLTY_READ = "qlty b2624ca, qlty-config/default.toml, read 25 Nov 2026";

/** One analyser's default for a smell, as published. */
export interface LimitSource {
  analyser: Analyser;
  /** The rule or threshold, by the analyser's own name. */
  rule: string;
  /** Its default, in every language it was read for unless `byLanguage` says otherwise. */
  value: number;
  /** A language whose default differs from `value`. */
  byLanguage?: Readonly<Record<string, number>>;
  /** `at`: flags a value at or past the default; `past`: only one above it. */
  flags: "at" | "past";
  /** Whether the analyser's default profile runs it, so its out-of-the-box gate does. */
  onByDefault: boolean;
  /** The languages it was read for; null where the analyser reads it the same in every language. */
  languages: readonly string[] | null;
  /** Where and when the default was read. */
  read: string;
}

export type SmellKey =
  | "complexity"
  | "cognitiveComplexity"
  | "lines"
  | "arguments"
  | "constructorArguments"
  | "nesting"
  | "bumps"
  | "conditionOperators"
  | "averageComplexity"
  | "duplicatedLines"
  | "returns"
  | "assertionBlocks"
  | "fileLines"
  | "fileComplexity";

export interface CodeHealthLimit {
  key: SmellKey;
  /** The smell's short name, as every word about a finding uses it. */
  name: string;
  /** What is counted, and in what. */
  counts: string;
  /** The most that passes, in every language `byLanguage` doesn't name. */
  limit: number;
  /** A language whose limit differs, because a source's default for it does. */
  byLanguage: Readonly<Record<string, number>>;
  /** The step between two values: 1 for a count, 0.1 for an average read to one decimal. */
  step: number;
  /** Held only in a file a change adds, so a file that grows past it is left to the review (AFK-10363). */
  newFilesOnly?: true;
  sources: readonly LimitSource[];
}

/**
 * How many asserts in a row make a large assertion block, which the
 * assertion blocks limit counts: CodeScene's
 * `unit_test_consecutive_asserts_for_large_block`, read as flagging at the
 * value, so a block of 4 is large (in Clojure, 6).
 */
export const LARGE_ASSERTION_BLOCK: { asserts: number; byLanguage: Readonly<Record<string, number>>; read: string } = {
  asserts: 4,
  byLanguage: { Clojure: 6 },
  read: CODESCENE_READ,
};

const codescene = (rule: string, value: number, byLanguage?: Record<string, number>, flags: "at" | "past" = "at"): LimitSource => ({
  analyser: "CodeScene",
  rule,
  value,
  ...(byLanguage ? { byLanguage } : {}),
  flags,
  onByDefault: true,
  languages: CODESCENE_LANGUAGES,
  read: CODESCENE_READ,
});

const sonar = (rule: string, value: number, onByDefault: boolean, byLanguage?: Record<string, number>, languages: readonly string[] | null = SONAR_LANGUAGES): LimitSource => ({
  analyser: "SonarQube",
  rule,
  value,
  ...(byLanguage ? { byLanguage } : {}),
  flags: "past",
  onByDefault,
  languages,
  read: SONAR_READ,
});

const qlty = (rule: string, value: number): LimitSource => ({
  analyser: "Qlty",
  rule,
  value,
  flags: "at",
  onByDefault: true,
  languages: null,
  read: QLTY_READ,
});

export const CODE_HEALTH_LIMITS: readonly CodeHealthLimit[] = [
  {
    key: "complexity",
    name: "complexity",
    counts: "a function's cyclomatic complexity",
    limit: 8,
    byLanguage: { Clojure: 7 },
    step: 1,
    sources: [
      codescene("function_cyclomatic_complexity_warning", 9, { Clojure: 8 }),
      sonar("S1541", 10, false, { Python: 15 }),
    ],
  },
  {
    key: "cognitiveComplexity",
    name: "cognitive complexity",
    counts: "a function's cognitive complexity",
    limit: 15,
    byLanguage: {},
    step: 1,
    sources: [sonar("S3776", 15, true), qlty("smells.function_complexity", 18)],
  },
  {
    key: "lines",
    name: "lines",
    counts: "a function's lines of code",
    limit: 69,
    byLanguage: { Clojure: 49, Go: 79, Perl: 79 },
    step: 1,
    sources: [
      codescene("function_lines_of_code_warning", 70, { Clojure: 50, Go: 80, Perl: 80 }),
      sonar("S138", 75, false, { JavaScript: 200, TypeScript: 200, Python: 100, Go: 120 }),
    ],
  },
  {
    key: "arguments",
    name: "arguments",
    counts: "a function's arguments",
    limit: 4,
    byLanguage: {},
    step: 1,
    sources: [
      codescene("function_max_arguments", 4, undefined, "past"),
      sonar("S107", 7, true, { Python: 13 }),
      qlty("smells.function_parameters", 6),
    ],
  },
  {
    key: "constructorArguments",
    name: "arguments",
    counts: "a constructor's arguments",
    limit: 5,
    byLanguage: {},
    step: 1,
    sources: [
      codescene("constructor_max_arguments", 5, undefined, "past"),
      sonar("S107", 7, true, { Python: 13 }),
      qlty("smells.function_parameters", 6),
    ],
  },
  {
    key: "nesting",
    name: "nesting",
    counts: "how deep a function's control flow nests",
    limit: 3,
    byLanguage: {},
    step: 1,
    sources: [
      codescene("function_nesting_depth_warning", 4),
      sonar("S134", 3, false, { Python: 4, Go: 4 }),
      qlty("smells.nested_control_flow", 5),
    ],
  },
  {
    key: "bumps",
    name: "bumps",
    counts: "a function's separate chunks of conditional logic nested 2 deep or more",
    limit: 1,
    byLanguage: {},
    step: 1,
    sources: [codescene("function_bumpy_road_bumps_for_warning", 2)],
  },
  {
    key: "conditionOperators",
    name: "operators in a condition",
    counts: "the logical operators in one condition",
    limit: 1,
    byLanguage: {},
    step: 1,
    sources: [
      codescene("function_complex_conditional_branches_warning", 2),
      sonar("S1067", 3, false, undefined, ["Java", "JavaScript", "TypeScript", "Go"]),
      qlty("smells.boolean_logic", 4),
    ],
  },
  {
    key: "averageComplexity",
    name: "average complexity",
    counts: "the mean cyclomatic complexity of a file's functions",
    limit: 3.9,
    byLanguage: { Go: 4.9, Perl: 4.9 },
    step: 0.1,
    sources: [codescene("file_mean_cyclomatic_complexity_warning", 4, { Go: 5, Perl: 5 })],
  },
  {
    key: "duplicatedLines",
    name: "duplicated lines",
    counts: "the lines of a block repeated elsewhere",
    limit: 9,
    byLanguage: {},
    step: 1,
    sources: [
      codescene("function_duplication_min_lines_of_code_for_check", 10),
      // A block of at least 10 lines and 100 tokens (in Java, 10 statements), in every language.
      { ...sonar("CPD minimum lines", 10, true, undefined, null), flags: "at", read: "SonarQube Server docs 2026.5, metrics definitions, Duplications, read 25 Nov 2026" },
      qlty("smells.identical_code", 15),
    ],
  },
  {
    key: "returns",
    name: "returns",
    counts: "a function's return statements",
    limit: 5,
    byLanguage: {},
    step: 1,
    sources: [qlty("smells.return_statements", 6)],
  },
  {
    key: "assertionBlocks",
    name: "assertion blocks",
    counts: "a test file's blocks of 4 or more asserts in a row (in Clojure, 6)",
    limit: 3,
    byLanguage: {},
    step: 1,
    sources: [codescene("unit_test_suite_number_of_large_assertion_blocks", 4)],
  },
  {
    key: "fileLines",
    name: "file lines",
    counts: "a new file's lines of code",
    limit: 999,
    byLanguage: { Clojure: 399, Kotlin: 599, Python: 599, Ruby: 599, Scala: 599 },
    step: 1,
    newFilesOnly: true,
    sources: [codescene("file_lines_of_code_for_warning", 1000, { Clojure: 400, Kotlin: 600, Python: 600, Ruby: 600, Scala: 600 })],
  },
  {
    key: "fileComplexity",
    name: "file complexity",
    counts: "a new file's total cognitive complexity",
    limit: 49,
    byLanguage: {},
    step: 1,
    newFilesOnly: true,
    sources: [qlty("smells.file_complexity", 50)],
  },
];

/** The most a source lets pass in a language. */
export function sourceAllows(source: LimitSource, language: string | null, step: number): number {
  const value = (language === null ? undefined : source.byLanguage?.[language]) ?? source.value;
  // toFixed drops the binary fraction a decimal step leaves, as 4 - 0.1 reads 3.9000000000000004.
  return source.flags === "at" ? Number((value - step).toFixed(10)) : value;
}

/** A limit's value in a language, or its value in every language its `byLanguage` doesn't name. */
export function limitIn(limit: CodeHealthLimit, language: string | null): number {
  return (language === null ? undefined : limit.byLanguage[language]) ?? limit.limit;
}

/** The limit a smell's key names. */
export function codeHealthLimit(key: SmellKey): CodeHealthLimit {
  const found = CODE_HEALTH_LIMITS.find((l) => l.key === key);
  if (!found) throw new Error(`no Code health limit ${key}`);
  return found;
}

function listed(names: readonly string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** A limit's cell in the starter text's table: its value, and each language's own in brackets. */
export function limitCell(limit: CodeHealthLimit): string {
  const groups = new Map<number, string[]>();
  for (const [language, value] of Object.entries(limit.byLanguage)) groups.set(value, [...(groups.get(value) ?? []), language]);
  const extra = [...groups.entries()].map(([value, languages]) => `${listed(languages)} ${value}`);
  return extra.length ? `${limit.limit} (${extra.join("; ")})` : String(limit.limit);
}

/**
 * The starter text's Limits table, one row a smell, as the text carries it
 * word for word. A constructor's arguments share the arguments row.
 */
export function limitsTable(): string {
  const rows = ["| Smell | What it counts | Limit |", "|---|---|---|"];
  for (const limit of CODE_HEALTH_LIMITS) {
    if (limit.key === "constructorArguments") continue;
    const cell = limit.key === "arguments" ? `${limitCell(limit)} (a constructor's ${limitCell(codeHealthLimit("constructorArguments"))})` : limitCell(limit);
    rows.push(`| ${limit.name} | ${limit.counts} | ${cell} |`);
  }
  return rows.join("\n");
}
