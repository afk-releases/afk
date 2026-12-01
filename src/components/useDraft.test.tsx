// @vitest-environment jsdom
//
// A box's kept draft (AFK-3092): restored after mount, never over what was
// typed since, and a box that works as ever where storage refuses.

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draftsFor, readDraft, setFileShelf, writeDraft, type DraftFile, type FileShelf } from "@/lib/drafts";
import { useDraft } from "./useDraft";
import { useAttachments } from "./Attachments";

const SHOT: DraftFile = { name: "kept.png", mediaType: "image/png", data: "AAA", dataUrl: "data:image/png;base64,AAA" };

/** A shelf whose read waits until the test lets it go, as IndexedDB's can. */
function slowShelf(files: DraftFile[]) {
  let release = () => {};
  const read = new Promise<void>((resolve) => (release = resolve));
  const shelf: FileShelf = {
    get: async () => {
      await read;
      return { files, at: Date.now() };
    },
    put: async () => {},
    remove: async () => {},
    entries: async () => [],
  };
  return { shelf, release };
}

function Box({ draftKey }: { draftKey: string }) {
  const [text, setText] = useState("");
  const draft = useDraft(draftKey, (kept) => setText(kept.text));
  return (
    <textarea
      aria-label="Message"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        draft.save(e.target.value);
      }}
    />
  );
}

beforeEach(() => {
  localStorage.clear();
  draftsFor("p-avery");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setFileShelf(null);
  draftsFor(null);
});

describe("useDraft", () => {
  it("restores what was kept once the box mounts, and keeps what is typed", () => {
    writeDraft("session:s1", "where I left off");
    render(<Box draftKey="session:s1" />);
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    expect(box.value).toBe("where I left off");
    fireEvent.change(box, { target: { value: "where I left off, and more" } });
    expect(readDraft("session:s1")?.text).toBe("where I left off, and more");
  });

  it("leaves files added since the mount alone when the kept ones arrive late", async () => {
    const { shelf, release } = slowShelf([SHOT]);
    setFileShelf(shelf);
    const { result } = renderHook(() => useAttachments("session:s1"));
    const typed = new File(["x"], "typed-since.png", { type: "image/png" });
    await act(() => result.current.addFiles([typed]));
    await act(async () => release());
    await waitFor(() => expect(result.current.drafts.map((d) => d.name)).toEqual(["typed-since.png"]));
  });

  it("fills an untouched tray when the kept files arrive late", async () => {
    const { shelf, release } = slowShelf([SHOT]);
    setFileShelf(shelf);
    const { result } = renderHook(() => useAttachments("session:s1"));
    await act(async () => release());
    await waitFor(() => expect(result.current.drafts.map((d) => d.name)).toEqual(["kept.png"]));
  });

  it("works as ever, throwing nothing, where storage refuses every call", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    render(<Box draftKey="session:s1" />);
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    fireEvent.change(box, { target: { value: "still typed" } });
    expect(box.value).toBe("still typed");
  });
});
