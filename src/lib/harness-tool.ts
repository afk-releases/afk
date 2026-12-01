import { z } from "zod";

/**
 * What a tool may hand back, for the one tool that has something other than
 * words to say.
 *
 * Every tool in this codebase returned a string until `read_asset`, and
 * almost all of them still do — a string is normalised into a single text
 * block by both servers, so nothing that returns one changed. What a picture
 * needs is the block shape the model actually looks at: an `image` block, not
 * a sentence describing one.
 */
export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

/**
 * The shape every tool in this codebase takes, whatever it acts on: a name,
 * the description the agent reads, a zod schema for its arguments, and the
 * body. Servers turn these into MCP tools — `docs-mcp.ts` in-process for
 * in-app sessions, `api/mcp/route.ts` over HTTP for outside ones — so a tool
 * is written once here and served either way.
 */
export interface HarnessTool {
  name: string;
  description: string;
  schema: z.ZodRawShape;
  run(args: never): Promise<string | ToolContent[]> | string | ToolContent[];
}

export function defTool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  schema: S,
  run: (
    args: z.infer<z.ZodObject<S>>,
  ) => Promise<string | ToolContent[]> | string | ToolContent[],
): HarnessTool {
  return { name, description, schema, run } as HarnessTool;
}

/**
 * A tool whose result is prose, which is all of them but `read_asset`.
 *
 * Named so that a caller holding one — a test asserting on JSON, most often —
 * can say which half of the contract it is exercising rather than narrowing an
 * `await` by hand at every call.
 */
export type TextTool = Omit<HarnessTool, "run"> & {
  run(args: never): Promise<string> | string;
};

/** One tool result as MCP carries it: a bare string is one text block. */
export function toolContent(result: string | ToolContent[]): ToolContent[] {
  return typeof result === "string" ? [{ type: "text", text: result }] : result;
}

/**
 * The strict equivalent of a tool's raw shape (AFK-361): every object it
 * contains, at every depth, refuses a key it does not name instead of
 * silently discarding it. Zod's own `.strict()` is not recursive — it
 * guards the object it is called on and nothing nested inside it — so an
 * `ask_questions` option's `recommended` mistyped one level down would stay
 * silent even with the top-level shape made strict by hand. This walks the
 * whole tree instead, and is the one place that does, so every tool gets it
 * by writing an ordinary `z.object(...)` at the point it nests one, the same
 * as before this existed.
 *
 * Both servers call this on a tool's shape and use *that one object* for
 * everything: the schema they advertise and the parse they validate against.
 * Building either separately risks the two drifting — a served schema that
 * says a key is fine while the parse that follows it refuses, which is worse
 * than today's silence because a caller cannot even tell from what it was
 * shown.
 */
export function strictSchema(shape: z.ZodRawShape): z.ZodType {
  return deepStrict(z.object(shape));
}

/**
 * Reaches into a schema's own definition (`_zod.def`) to rebuild a container
 * — an object, an array, an optional — with its contents made strict, while
 * keeping every check and every `.describe()` the original carried. Zod's
 * public API has no "map over what this wraps" for that; `zod-compat.js`,
 * the MCP SDK's own module that turns a raw shape into a schema, reaches
 * into the same `_zod.def` for the same reason, so this is not reaching any
 * deeper than that dependency already does.
 */
function deepStrict(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape;
    const validKeys = Object.keys(shape);
    // `z.ZodRawShape` (`$ZodShape`) is `Readonly<{...}>`, so the shape being
    // rebuilt is typed as a plain record and handed to `z.strictObject`,
    // which accepts one structurally, rather than declared as the readonly
    // type it will end up as.
    const strictShape: Record<string, z.ZodType> = {};
    for (const key of validKeys) strictShape[key] = deepStrict(shape[key]);
    return withMeta(schema, z.strictObject(strictShape, { error: unknownKeyMessage(validKeys) }));
  }
  if (schema instanceof z.ZodArray) {
    const def = zodDef<{ element: z.ZodType }>(schema);
    return withMeta(schema, rebuild(schema, { ...def, element: deepStrict(def.element) }));
  }
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault
  ) {
    const def = zodDef<{ innerType: z.ZodType }>(schema);
    return withMeta(schema, rebuild(schema, { ...def, innerType: deepStrict(def.innerType) }));
  }
  // Every other node (a string, an enum, a union of them...) has nothing
  // nested inside it that an unknown key could hide in, so it is left as it
  // was built.
  return schema;
}

function zodDef<D>(schema: z.ZodType): D {
  return (schema as unknown as { _zod: { def: D } })._zod.def;
}

function rebuild(original: z.ZodType, def: unknown): z.ZodType {
  const Ctor = original.constructor as new (def: unknown) => z.ZodType;
  return new Ctor(def);
}

/**
 * `.describe()` lands in zod's global registry, keyed by the exact schema
 * instance — not on the schema's own definition — so a container rebuilt
 * with new contents (above) is a new instance the registry has never seen,
 * and reads back with no description at all. Carrying it over is what keeps
 * a rebuilt field as legible to the agent as it was before.
 */
function withMeta(original: z.ZodType, rebuilt: z.ZodType): z.ZodType {
  const meta = original.meta();
  return meta ? rebuilt.meta(meta) : rebuilt;
}

/**
 * The message a strict object gives back for a key it does not recognise —
 * named beside the nearest key that *is* recognised when one is close enough
 * to be the typo it probably was, so a mistyped parameter costs one retry
 * instead of a silent no-op (AFK-361). Attached only to `unrecognized_keys`
 * — every other issue (a missing field, a wrong type) falls through to
 * zod's own message unchanged.
 */
function unknownKeyMessage(validKeys: string[]) {
  return (issue: { code: string; keys?: string[] }): string | undefined => {
    if (issue.code !== "unrecognized_keys" || !issue.keys) return undefined;
    const named = issue.keys.map((key) => {
      const suggestion = nearestKey(key, validKeys);
      return suggestion ? `"${key}" (did you mean "${suggestion}"?)` : `"${key}"`;
    });
    const noun = issue.keys.length === 1 ? "parameter" : "parameters";
    const known = validKeys.length > 0 ? validKeys.join(", ") : "no parameters";
    return `unknown ${noun}: ${named.join(", ")} — this tool takes: ${known}`;
  };
}

/**
 * The closest of `validKeys` to `key` by edit distance, and only when it is
 * close enough that it was probably a typo of it rather than a different key
 * entirely — `body` on a tool with no field near that name should get the
 * plain refusal, not a guess. The cutoff scales with length: half the
 * longer of the two strings, rounded up, so short names still get a
 * suggestion and long ones are not matched on a handful of shared letters.
 */
function nearestKey(key: string, validKeys: string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of validKeys) {
    const distance = levenshtein(key, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  if (best === undefined) return undefined;
  const threshold = Math.ceil(Math.max(key.length, best.length) / 2);
  return bestDistance <= threshold ? best : undefined;
}

function levenshtein(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [
    i,
    ...new Array(b.length).fill(0),
  ]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  return d[a.length][b.length];
}
