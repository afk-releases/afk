import { describe, expect, it } from "vitest";
import { readOf, SANDBOX_CASES, sandboxPath } from "./sandbox-cases.fixture.ts";
import { sandboxStore } from "./sandbox-kube.fixture.ts";

// The suite's Sandbox store held to the cases a real kube-apiserver answers
// in sandbox.kube.test.ts (AFK-7448): the one table, so a store that answers
// differently from the API server fails here.

describe("the suite's Sandbox store", () => {
  it.each(SANDBOX_CASES.map((c) => [c.title, c] as const))("%s", async (_title, c) => {
    const store = sandboxStore();
    const name = await c.run(store.kube);
    expect(readOf(await store.kube.get(sandboxPath(name)))).toEqual(c.expected);
  });
});
