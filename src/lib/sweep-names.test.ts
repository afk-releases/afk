import { describe, expect, it } from "vitest";
import { declared, diffNames, oneSided } from "./sweep-names";

/** The names a landing's diff adds or removes, as `read_sweep` matches sentences on them (AFK-10938). */

describe("the names a landing's diff adds or removes", () => {
  it("reads top-level and exported declarations, SQL tables and columns, YAML keys and Terraform blocks, never a function's locals", () => {
    expect(declared("src/a.ts", "export async function readSweep(productId: string) {")).toEqual(["readSweep"]);
    expect(declared("src/a.ts", "const SENTENCE_CHARS = 750;")).toEqual(["SENTENCE_CHARS"]);
    expect(declared("src/a.ts", "export interface SweepLanding {")).toEqual(["SweepLanding"]);
    expect(declared("src/a.ts", "  const local = 1;")).toEqual([]);
    expect(declared("x.sql", "CREATE TABLE sweep_marks (id text); ALTER TABLE todos ADD COLUMN wait_set_at timestamptz;")).toEqual(["sweep_marks", "wait_set_at"]);
    expect(declared("values.yaml", "gateway:")).toEqual(["gateway"]);
    expect(declared("values.yaml", "  memoryLimit: 1Gi")).toEqual(["memoryLimit"]);
    expect(declared("values.yaml", "    deeper: 1")).toEqual([]);
    expect(declared("main.tf", 'resource "azurerm_subnet" "sessions" {')).toEqual(["sessions"]);
    expect(declared("docs/a.md", "export function notCode() {}")).toEqual([]);
  });

  it("keeps a name on one side alone, of five characters or more: added, removed or renamed, never a line merely edited", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-export function oldName() {",
      "+export function newName() {",
      "-export const KEPT = 1;",
      "+export const KEPT = 2;",
      "-export function edited(a: string) {",
      "+export function edited(a: string, b: string) {",
      "+export const tiny = 1;",
      "diff --git a/k8s/x.sql b/k8s/x.sql",
      "--- a/k8s/x.sql",
      "+++ b/k8s/x.sql",
      "@@ -1,2 +0,0 @@",
      "--- a comment the hunk removes, never a header",
      "-CREATE TABLE gone_table (id text);",
      "diff --git a/src/gone.ts b/src/gone.ts",
      "--- a/src/gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-export interface GoneShape {",
    ].join("\n");
    expect(oneSided(diffNames(diff))).toEqual(["GoneShape", "gone_table", "newName", "oldName"]);
  });
});
