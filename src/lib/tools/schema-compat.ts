/**
 * Whether a tool's new input still takes every call its old input took
 * (AFK-783). Sessions outlive an install, and a session's CLI keeps the tool
 * list it loaded until afk tells it the list changed, so a call made in the
 * old shape can reach the new server. A change is compatible when every call
 * the old schema allowed, the new one allows too: a new field optional, an
 * enum or a bound widened, a type joined by another. Anything else is a
 * break, and `schema-compat.test.ts` refuses it against the committed
 * baseline unless the landing records the break on purpose.
 *
 * It reads JSON Schema as `z.toJSONSchema` writes it for afk's strict tool
 * inputs, and is conservative past that: a keyword it does not know that
 * differs is a break.
 */

type Schema = Record<string, unknown>;

/** Keywords that say nothing about which calls a schema accepts. */
const PROSE = new Set(["description", "title", "default", "examples", "$schema", "deprecated"]);
/** Keywords `inputBreaks` reads, and so may differ without being called a break by the catch-all. */
const READ = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "anyOf",
  "oneOf",
  "enum",
  "const",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "pattern",
  "format",
]);

const isSchema = (x: unknown): x is Schema => !!x && typeof x === "object" && !Array.isArray(x);

/** A schema with every prose keyword taken out, at every depth: what a baseline keeps. */
export function withoutProse(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutProse);
  if (!isSchema(schema)) return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([k]) => !PROSE.has(k))
      .map(([k, v]) => {
        if (k === "enum" || k === "const" || k === "required") return [k, v];
        // `properties` maps field names, which may be `title` or `description`, to schemas.
        if (k === "properties" && isSchema(v)) return [k, Object.fromEntries(Object.entries(v).map(([f, s]) => [f, withoutProse(s)]))];
        return [k, withoutProse(v)];
      }),
  );
}

function typesOf(s: Schema): Set<string> | null {
  if (typeof s.type === "string") return new Set([s.type]);
  if (Array.isArray(s.type)) return new Set(s.type as string[]);
  return null;
}

function valuesOf(s: Schema): unknown[] | null {
  if ("const" in s) return [s.const];
  if (Array.isArray(s.enum)) return s.enum;
  return null;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What a call valid against `before` could do that `after` refuses, one line
 * each, naming where in the input; empty where `after` takes every such call.
 */
export function inputBreaks(before: unknown, after: unknown, at = "$"): string[] {
  if (after === true || (isSchema(after) && Object.keys(withoutProse(after) as Schema).length === 0)) return [];
  if (!isSchema(before) || !isSchema(after)) return same(before, after) ? [] : [`${at}: changed in a way that cannot be compared`];

  // A union before: each of its branches must still be taken.
  const beforeBranches = (before.anyOf ?? before.oneOf) as unknown[] | undefined;
  if (beforeBranches) return beforeBranches.flatMap((b) => inputBreaks(b, after, at));
  // A union after: what was taken must fit one of its branches.
  const afterBranches = (after.anyOf ?? after.oneOf) as unknown[] | undefined;
  if (afterBranches) {
    const tried = afterBranches.map((a) => inputBreaks(before, a, at));
    if (tried.some((t) => t.length === 0)) return [];
    return tried.reduce((best, t) => (t.length < best.length ? t : best));
  }

  const out: string[] = [];
  const beforeTypes = typesOf(before);
  const afterTypes = typesOf(after);
  if (afterTypes) {
    const taken = (t: string) => afterTypes.has(t) || (t === "integer" && afterTypes.has("number"));
    if (!beforeTypes) out.push(`${at}: now only ${[...afterTypes].join(" or ")}`);
    else for (const t of beforeTypes) if (!taken(t)) out.push(`${at}: no longer takes ${t} (now ${[...afterTypes].join(" or ")})`);
    if (out.length) return out;
  }

  const afterValues = valuesOf(after);
  if (afterValues) {
    const beforeValues = valuesOf(before);
    if (!beforeValues) out.push(`${at}: now only ${afterValues.map((v) => JSON.stringify(v)).join(", ")}`);
    else for (const v of beforeValues) if (!afterValues.some((w) => same(v, w))) out.push(`${at}: no longer takes ${JSON.stringify(v)}`);
  }

  for (const [kw, tighter] of [
    ["minimum", (a: number, b: number) => a > b],
    ["exclusiveMinimum", (a: number, b: number) => a > b],
    ["minLength", (a: number, b: number) => a > b],
    ["minItems", (a: number, b: number) => a > b],
    ["maximum", (a: number, b: number) => a < b],
    ["exclusiveMaximum", (a: number, b: number) => a < b],
    ["maxLength", (a: number, b: number) => a < b],
    ["maxItems", (a: number, b: number) => a < b],
  ] as const) {
    const a = after[kw];
    const b = before[kw];
    if (typeof a !== "number") continue;
    if (typeof b !== "number" || tighter(a, b)) out.push(`${at}: ${kw} ${typeof b === "number" ? `${b} → ` : ""}${a}`);
  }
  for (const kw of ["pattern", "format"] as const) {
    if (after[kw] !== undefined && !same(after[kw], before[kw])) out.push(`${at}: ${kw} now ${JSON.stringify(after[kw])}`);
  }

  if (isSchema(before.properties) || isSchema(after.properties)) {
    const beforeProps = (before.properties ?? {}) as Schema;
    const afterProps = (after.properties ?? {}) as Schema;
    const beforeRequired = new Set((before.required ?? []) as string[]);
    for (const [key, schema] of Object.entries(beforeProps)) {
      if (key in afterProps) out.push(...inputBreaks(schema, afterProps[key], `${at}.${key}`));
      else if (after.additionalProperties === false) out.push(`${at}: no longer takes ${key}`);
      else if (isSchema(after.additionalProperties)) out.push(...inputBreaks(schema, after.additionalProperties, `${at}.${key}`));
    }
    for (const key of (after.required ?? []) as string[]) {
      if (!beforeRequired.has(key)) out.push(`${at}: now requires ${key}`);
    }
    if (after.additionalProperties === false && before.additionalProperties !== false) {
      out.push(`${at}: no longer takes keys it does not name`);
    }
  }

  if (before.items !== undefined || after.items !== undefined) {
    out.push(...inputBreaks(before.items ?? true, after.items ?? true, `${at}[]`));
  }

  for (const kw of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (PROSE.has(kw) || READ.has(kw)) continue;
    if (!same(before[kw], after[kw])) out.push(`${at}: ${kw} changed, which this check cannot prove compatible`);
  }
  return out;
}

/**
 * Every tool's input, as a baseline holds it: by tool name, each distinct
 * input with the surfaces it is served on, prose taken out.
 */
export type CatalogueInputs = Record<string, { on: string[]; input: unknown }[]>;

export function catalogueInputs(entries: { surface: string; name: string; input: unknown }[]): CatalogueInputs {
  const out: CatalogueInputs = {};
  for (const { surface, name, input } of entries) {
    const bare = withoutProse(input);
    const variants = (out[name] ??= []);
    const match = variants.find((v) => same(v.input, bare));
    if (match) {
      if (!match.on.includes(surface)) match.on.push(surface);
    } else variants.push({ on: [surface], input: bare });
  }
  return Object.fromEntries(Object.keys(out).sort().map((name) => [name, out[name]]));
}

/**
 * Where the current catalogue refuses a call the baseline's took: a tool no
 * longer served on a surface it was, or an input that broke. One line each,
 * naming the tool and its surfaces.
 */
export function catalogueBreaks(baseline: CatalogueInputs, current: CatalogueInputs): string[] {
  const out: string[] = [];
  for (const [name, variants] of Object.entries(baseline)) {
    for (const { on, input } of variants) {
      const gone: string[] = [];
      const byVariant = new Map<unknown, string[]>();
      for (const surface of on) {
        const now = current[name]?.find((v) => v.on.includes(surface));
        if (!now) gone.push(surface);
        else byVariant.set(now, [...(byVariant.get(now) ?? []), surface]);
      }
      if (gone.length) out.push(`${name} (${gone.join(", ")}): no longer served`);
      for (const [now, surfaces] of byVariant) {
        for (const line of inputBreaks(input, (now as { input: unknown }).input)) out.push(`${name} (${surfaces.join(", ")}): ${line}`);
      }
    }
  }
  return out;
}
