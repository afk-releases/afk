import { expect, it } from "vitest";
import { criteriaMapLines } from "./criteria-map";

const entry = (n: number) => ({ n, shownBy: `case ${n}`, atBase: `case ${n} failed at its first expect` });

it("lists a stored criteria map's entries in the criteria's order (AFK-10641)", () => {
  expect(criteriaMapLines([entry(2), entry(1)])).toEqual(["1. shown by: case 1 — at the base: case 1 failed at its first expect", "2. shown by: case 2 — at the base: case 2 failed at its first expect"]);
});
