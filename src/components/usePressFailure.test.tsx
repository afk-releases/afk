// @vitest-environment jsdom
//
// AFK-11246. A press's failure line: led by what failed in `pressFailure`'s
// words, cleared as the press is made again, and nothing where afk took it.

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Sent } from "@/lib/write-gate";
import { usePressFailure } from "./usePressFailure";

const refused: Sent<unknown> = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
const took: Sent<unknown> = { ok: true, status: 200, data: {} };

describe("a press's failure line", () => {
  it("words a refusal led by what failed, and hands the answer back", async () => {
    const { result } = renderHook(() => usePressFailure());
    let res: Sent<unknown> | undefined;
    await act(async () => {
      res = await result.current.saying("Couldn't end it", Promise.resolve(refused));
    });
    expect(res).toBe(refused);
    expect(result.current.failure).toBe("Couldn't end it: afk couldn't be reached.");
  });

  it("clears the last line as the press is made again, and keeps none where afk took it", async () => {
    const { result } = renderHook(() => usePressFailure());
    await act(async () => {
      await result.current.saying("Couldn't end it", Promise.resolve(refused));
    });
    let answer!: (s: Sent<unknown>) => void;
    let sent!: Promise<Sent<unknown>>;
    act(() => {
      sent = result.current.saying("Couldn't end it", new Promise((r) => (answer = r)));
    });
    expect(result.current.failure).toBeNull();
    await act(async () => {
      answer(took);
      await sent;
    });
    expect(result.current.failure).toBeNull();
  });

  it("reads a door's 504 alone, since afk goes on with the work", async () => {
    const { result } = renderHook(() => usePressFailure());
    const cut: Sent<unknown> = { ok: false, status: 504, data: {}, line: "afk answered 504: upstream request timeout. It may still go through." };
    await act(async () => {
      await result.current.saying("Couldn't end it", Promise.resolve(cut));
    });
    expect(result.current.failure).toBe(cut.line);
  });
});
