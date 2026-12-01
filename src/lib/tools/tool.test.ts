import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { addTodoTool, todoWriteTools } from "./side-door";
import { askQuestionsSchema } from "./questions";
import { strictSchema } from "../harness-tool";
import { everySurface } from "./whole-catalogue";

/**
 * AFK-361: a mistyped or otherwise unknown argument used to parse away
 * silently, with the call reporting success on whatever was left. These
 * exercise `strictSchema`, the one place both servers now build the object
 * that advertises a tool's arguments and the one that validates a call
 * against them.
 */

describe("strictSchema", () => {
  it("still parses a call that names only real keys", () => {
    const schema = strictSchema({ title: z.string(), body: z.string().optional() });
    const parsed = schema.safeParse({ title: "x" });
    expect(parsed.success).toBe(true);
  });

  it("refuses an unknown top-level key instead of silently dropping it", () => {
    const schema = strictSchema({ title: z.string() });
    const parsed = schema.safeParse({ title: "x", subtitle: "y" });
    expect(parsed.success).toBe(false);
  });

  it("names every unknown key, not just the first", () => {
    const schema = strictSchema({ title: z.string() });
    const parsed = schema.safeParse({ title: "x", subtitle: "y", author: "z" });
    expect(parsed.success).toBe(false);
    const message = parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("\n");
    expect(message).toContain("subtitle");
    expect(message).toContain("author");
  });

  it("suggests the nearest real key when one is close enough to be the typo it probably was", () => {
    const schema = strictSchema({ epic: z.string().optional(), title: z.string() });
    const parsed = schema.safeParse({ title: "x", epic_id: "y" });
    expect(parsed.success).toBe(false);
    const message = parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("\n");
    expect(message).toContain('"epic_id"');
    expect(message).toContain('did you mean "epic"');
  });

  it("says nothing was close enough when nothing was", () => {
    const schema = strictSchema({ todo_id: z.string(), outcome: z.string().optional() });
    const parsed = schema.safeParse({ todo_id: "t1", body: "why it closed" });
    expect(parsed.success).toBe(false);
    const message = parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("\n");
    expect(message).toContain('"body"');
    expect(message).not.toContain("did you mean");
  });

  it("refuses an unknown key nested inside an array of objects, not just at the top", () => {
    // set_agenda's own shape: an array of { decision, answer? }.
    const schema = strictSchema({
      decisions: z.array(z.object({ decision: z.string(), answer: z.string().optional() })).min(1),
    });
    const parsed = schema.safeParse({ decisions: [{ decision: "x", reason: "y" }] });
    expect(parsed.success).toBe(false);
    const message = parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("\n");
    expect(message).toContain('"reason"');
    // Zod reports the issue at its own nesting, which is how a caller finds
    // which element of which array it was.
    const issue = parsed.success ? undefined : parsed.error.issues[0];
    expect(issue?.path).toEqual(["decisions", 0]);
  });

  it("keeps array length checks intact after making the element strict", () => {
    const schema = strictSchema({
      decisions: z.array(z.object({ decision: z.string() })).min(1).max(2),
    });
    expect(schema.safeParse({ decisions: [] }).success).toBe(false);
    expect(
      schema.safeParse({
        decisions: [{ decision: "a" }, { decision: "b" }, { decision: "c" }],
      }).success,
    ).toBe(false);
    expect(schema.safeParse({ decisions: [{ decision: "a" }] }).success).toBe(true);
  });

  it("keeps a field's description after rebuilding the optional wrapping it", () => {
    const schema = strictSchema({
      run: z.string().max(64).optional().describe("Which run, by name"),
    }) as z.ZodObject<{ run: z.ZodTypeAny }>;
    expect(schema.shape.run.description).toBe("Which run, by name");
  });

  it("leaves a schema with no nested object untouched in behaviour", () => {
    const schema = strictSchema({});
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ anything: 1 }).success).toBe(false);
  });
});

describe("strictSchema against real tool shapes", () => {
  it("refuses add_todo's real epic_id mistake and names epic", () => {
    // The exact failure AFK-361 was filed from: an exploration passed
    // epic_id where add_todo takes epic, and the call reported success.
    const tool = addTodoTool(undefined, null);
    const schema = strictSchema(tool.schema);
    const parsed = schema.safeParse({ title: "x", product_id: "p1", epic_id: "e1" });
    expect(parsed.success).toBe(false);
    const message = parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("\n");
    expect(message).toContain("did you mean \"epic\"");
  });

  it("refuses close_todo's real body mistake with no false suggestion", () => {
    // The other AFK-361 failure: close_todo has no body parameter at all
    // (the why goes through update_todo), and the call discarded it silently.
    const [, , close] = todoWriteTools();
    const schema = strictSchema(close.schema);
    const parsed = schema.safeParse({ todo_id: "t1", body: "a long closing record" });
    expect(parsed.success).toBe(false);
    const message = parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("\n");
    expect(message).toContain('"body"');
    expect(message).not.toContain("did you mean");
  });

  it("refuses an unknown key nested inside ask_questions' options array", () => {
    const schema = strictSchema(askQuestionsSchema);
    const parsed = schema.safeParse({
      questions: [
        {
          question: "Pick one",
          options: [
            { label: "a", recommended: true },
            { label: "b", reccomended: false },
          ],
        },
      ],
    });
    expect(parsed.success).toBe(false);
    const message = parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("\n");
    expect(message).toContain('"reccomended"');
    expect(message).toContain('did you mean "recommended"');
  });

  it("still accepts a well-formed ask_questions call", () => {
    const schema = strictSchema(askQuestionsSchema);
    const parsed = schema.safeParse({
      questions: [
        {
          question: "Pick one",
          options: [
            { label: "a", recommended: true },
            { label: "b" },
          ],
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });
});

/**
 * `.describe()` lives in zod's global registry, keyed by the exact schema
 * instance — `strictSchema` rebuilds every object, array, optional, nullable
 * and default it walks, and a rebuild path this suite never exercises drops
 * its description just as silently as the defect this whole fix is for. A
 * tool whose parameters lose their prose degrades every session that calls
 * it without anything failing loudly enough to notice (AFK-352, reviewing
 * this fix). So this checks the whole served catalogue at once — every
 * surface both servers actually hand out — rather than the handful of shapes
 * exercised above.
 */
describe("strictSchema preserves every description in the real catalogue", () => {
  /** Every {jsonPointer: description} pair a JSON Schema carries, at any depth. */
  function descriptionsIn(schema: unknown, path = "$"): Record<string, string> {
    const out: Record<string, string> = {};
    if (!schema || typeof schema !== "object") return out;
    const s = schema as Record<string, unknown>;
    if (typeof s.description === "string") out[path] = s.description;
    if (s.properties && typeof s.properties === "object") {
      for (const [key, value] of Object.entries(s.properties as Record<string, unknown>)) {
        Object.assign(out, descriptionsIn(value, `${path}.${key}`));
      }
    }
    if (s.items) Object.assign(out, descriptionsIn(s.items, `${path}[]`));
    return out;
  }

  it("carries every description across strictSchema, for every tool either server serves", async () => {
    for (const { tool } of await everySurface()) {
      const before = descriptionsIn(z.toJSONSchema(z.object(tool.schema)));
      const after = descriptionsIn(z.toJSONSchema(strictSchema(tool.schema)));
      expect(after, `descriptions changed on "${tool.name}"`).toEqual(before);
    }
  });
});
