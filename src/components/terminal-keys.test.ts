import { describe, expect, it } from "vitest";
import { control, keySequence } from "./terminal-keys";

describe("keySequence", () => {
  it("sends what a terminal expects for the keys iOS does not have", () => {
    expect(keySequence("esc", false)).toBe("\x1b");
    expect(keySequence("tab", false)).toBe("\t");
    expect(keySequence("left", false)).toBe("\x1b[D");
    expect(keySequence("right", false)).toBe("\x1b[C");
    expect(keySequence("up", false)).toBe("\x1b[A");
    expect(keySequence("down", false)).toBe("\x1b[B");
  });

  it("gives the arrows their modifier when ctrl is armed", () => {
    expect(keySequence("left", true)).toBe("\x1b[1;5D");
    expect(keySequence("right", true)).toBe("\x1b[1;5C");
    expect(keySequence("up", true)).toBe("\x1b[1;5A");
    expect(keySequence("down", true)).toBe("\x1b[1;5B");
  });

  it("leaves esc and tab alone, because ctrl-[ is escape and ctrl-I is tab", () => {
    expect(keySequence("esc", true)).toBe("\x1b");
    expect(keySequence("tab", true)).toBe("\t");
  });

  it("sends nothing for ctrl itself: it arms, and the next key travels", () => {
    expect(keySequence("ctrl", false)).toBe("");
    expect(keySequence("ctrl", true)).toBe("");
  });
});

describe("control", () => {
  it("makes ctrl-C the interrupt, in either case", () => {
    expect(control("c")).toBe("\x03");
    expect(control("C")).toBe("\x03");
  });

  it("covers the rest of the range a terminal masks", () => {
    expect(control("a")).toBe("\x01");
    expect(control("z")).toBe("\x1a");
    expect(control("d")).toBe("\x04");
    expect(control("[")).toBe("\x1b");
    expect(control("@")).toBe("\x00");
  });

  it("knows the two that do not fall out of the mask", () => {
    expect(control(" ")).toBe("\x00");
    expect(control("?")).toBe("\x7f");
  });

  it("leaves a character with no control form alone", () => {
    expect(control("1")).toBe("1");
    expect(control("é")).toBe("é");
  });

  it("leaves a paste alone, because many characters are not one keystroke", () => {
    // The case that matters: a secret pasted with ctrl left armed arrives
    // whole rather than as control codes.
    expect(control("s3cr3t-token-value")).toBe("s3cr3t-token-value");
  });
});
