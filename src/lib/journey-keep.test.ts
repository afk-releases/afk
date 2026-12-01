import { describe, expect, it } from "vitest";
import { addJourney } from "./store/bound/journeys";
import { createProduct } from "./store/bound/products";
import { deleteSetting, setSetting } from "./store/bound/settings";
import { endRecording, markJourneysChanged, openRecordings, recordingClipsDue, startRecording } from "./store/bound/journey-recordings";
import { RECORDINGS_KEPT } from "./store/journey-recordings";
import { recordingsKept, RECORDINGS_KEPT_SETTING } from "./journey-keep";

describe("how many of a journey's recordings keep their clips (AFK-8998)", () => {
  it("keeps the newest the installation sets, else RECORDINGS_KEPT, and names the rest due", async () => {
    const product = await createProduct(`keep-${Math.random().toString(36).slice(2, 8)}`);
    const j = await addJourney({ productId: product.id, title: "A guest orders", roles: ["Guest"], why: "It matters." });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      await markJourneysChanged(product.id, "app", [{ ref: j.ref, reason: "its test changed" }]);
      const open = (await openRecordings()).find((r) => r.journeyId === j.id && r.state === "waiting")!;
      await startRecording(open.id, String(i).repeat(40));
      await endRecording(open.id, { state: "recorded", file: `${i}.mp4`, durationMs: 1_000, steps: [] });
      ids.push(open.id);
      // Each ends after the one before, so the newest is read as newest.
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await recordingClipsDue(j.id, 4)).toEqual([]);
    expect((await recordingClipsDue(j.id, 2)).map((d) => d.id).sort()).toEqual(ids.slice(0, 2).sort());

    expect(await recordingsKept()).toBe(RECORDINGS_KEPT);
    try {
      for (const [stored, read] of [["2", 2], ["0", RECORDINGS_KEPT], ["2.5", RECORDINGS_KEPT], ["many", RECORDINGS_KEPT]] as const) {
        await setSetting(RECORDINGS_KEPT_SETTING, stored);
        expect(await recordingsKept()).toBe(read);
      }
    } finally {
      await deleteSetting(RECORDINGS_KEPT_SETTING);
    }
  });
});
