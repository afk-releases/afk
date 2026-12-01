// @vitest-environment jsdom
//
// AFK-2052, Q8. The Models card reads as accessible to axe: at All clients
// with a base set and every job's row, one job on a model the CLI no longer
// offers; at a product whose account can't run a stored model; and with a
// row's picker open, its clear, its models and its effort dial.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_JOBS, type SessionJob } from "@/lib/domain/jobs";
import type { ModelOption } from "@/lib/session-client";
import { expectAccessible } from "./test-a11y";

type Source = { level: "all" | "client" | "product" | "role"; name: string; base: boolean };
const ALL_BASE: Source = { level: "all", name: "All clients", base: true };

const rung = (over: Record<string, unknown> = {}) => ({
  stored: null as string | null,
  resolved: "fixture-large",
  from: ALL_BASE as Source | null,
  inherited: "fixture-large",
  inheritedFrom: ALL_BASE as Source | null,
  unrunnable: false,
  storedEffort: null,
  resolvedEffort: "high",
  effortFrom: ALL_BASE as Source | null,
  inheritedEffort: "high",
  inheritedEffortFrom: ALL_BASE as Source | null,
  ...over,
});

const models: ModelOption[] = [
  { value: "fixture-large", displayName: "Fixture Large", description: "The larger fixture model", supportsEffort: true },
  { value: "fixture-small", displayName: "Fixture Small", description: "The smaller fixture model" },
];

function settings(atProduct: boolean) {
  const jobs = Object.fromEntries(SESSION_JOBS.map((j) => [j, rung()])) as Record<SessionJob, ReturnType<typeof rung>>;
  if (atProduct) {
    jobs.do = rung({ stored: "fixture-retired", unrunnable: true });
    return {
      models,
      offered: ["fixture-large"],
      account: { name: "Fixture account", provider: "anthropic" },
      base: rung({ stored: "fixture-large", from: { level: "product", name: "Fixture product", base: true }, storedEffort: "medium", resolvedEffort: "medium" }),
      jobs,
    };
  }
  jobs.verify = rung({ stored: "fixture-gone", from: ALL_BASE });
  jobs.explore = rung({ stored: "fixture-small", resolved: "fixture-small", from: { level: "all", name: "All clients", base: false } });
  return { models, offered: null, account: null, base: rung({ stored: "fixture-large", storedEffort: "high" }), jobs };
}

let view = settings(false);
// What a pick answers, which a test may refuse or hold (AFK-11246).
const press: { answer: () => Promise<unknown> } = { answer: async () => ({ ok: true, status: 200, data: view }) };
vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDelayed: () => true,
  useDetail: () => ({ data: view, setData: () => {}, refresh: () => {} }),
  mutate: () => press.answer(),
}));

const { default: ModelsCard } = await import("./ModelsCard");

afterEach(() => {
  cleanup();
  press.answer = async () => ({ ok: true, status: 200, data: view });
  vi.restoreAllMocks();
});

/** Opens the first row's picker and picks the smaller model. */
async function pickSmall() {
  fireEvent.click(screen.getAllByRole("button", { name: /Fixture Large/ })[0]);
  await screen.findByRole("menu");
  fireEvent.click(screen.getAllByRole("menuitemradio", { name: /Fixture Small/ })[0]);
}

describe("the Models card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    view = settings(false);
    render(<ModelsCard level={{ kind: "all" }} />);
    await expectAccessible(document.body, "ModelsCard");
  });

  it("reads as accessible to axe at a product whose account can't run a stored model (Q8)", async () => {
    view = settings(true);
    render(<ModelsCard level={{ kind: "product", id: "fixture-product" }} name="Fixture product" parent="Fixture client" />);
    await expectAccessible(document.body, "ModelsCard");
  });

  it("reads as accessible to axe with a row's picker open (Q8)", async () => {
    view = settings(false);
    render(<ModelsCard level={{ kind: "all" }} />);
    fireEvent.click(screen.getAllByRole("button", { name: /Fixture Large/ })[0]);
    await screen.findByRole("menu");
    await expectAccessible(document.body, "ModelsCard");
  });

  it("says a pick that never reached afk under the card's rungs, never in alert() (AFK-11246)", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    press.answer = async () => ({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." });
    view = settings(false);
    render(<ModelsCard level={{ kind: "all" }} />);
    await pickSmall();
    expect((await screen.findByRole("alert")).textContent).toBe("Could not change the model default: afk couldn't be reached.");
    expect(said).not.toHaveBeenCalled();
  });

  it("says Saving… on the rung until afk answers with the settings it now holds (AFK-11246)", async () => {
    let answer: ((res: unknown) => void) | null = null;
    press.answer = () => new Promise((done) => (answer = done));
    view = settings(false);
    render(<ModelsCard level={{ kind: "all" }} />);
    await pickSmall();
    await waitFor(() => expect(answer).not.toBeNull());
    expect(screen.getByText("Saving…")).toBeTruthy();
    await act(async () => answer!({ ok: true, status: 200, data: view }));
    await waitFor(() => expect(screen.queryByText("Saving…")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("wraps a picker's label inside its trigger rather than truncating where its model comes from (AFK-8465)", () => {
    view = settings(true);
    render(<ModelsCard level={{ kind: "product", id: "fixture-product" }} name="Fixture product" parent="Fixture client" />);
    const triggers = screen.getAllByRole("button", { name: /Fixture Large/ });
    expect(triggers.length).toBeGreaterThan(1);
    for (const trigger of triggers) {
      // Taller as its label wraps, never shorter than 44pt below lg, and held to the card.
      expect(trigger.className).toMatch(/\bmin-h-11\b/);
      expect(trigger.className).toMatch(/\bmax-w-full\b/);
      expect(trigger.className).not.toMatch(/(^|\s)h-11\b/);
      expect(trigger.querySelector(".truncate")).toBeNull();
    }
  });
});

describe("the Models card on a Kiro seat's list (AFK-8555)", () => {
  const KIRO = { account: "Team seat", defaultFamily: "Sonnet" };
  const kiroModels: ModelOption[] = [
    { value: "opus", resolvedModel: "claude-opus-5.5", displayName: "Opus", description: "Runs claude-opus-5.5 on Kiro now", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
    { value: "sonnet", resolvedModel: "claude-sonnet-5.5", displayName: "Sonnet", description: "Runs claude-sonnet-5.5 on Kiro now", supportsEffort: true },
  ];
  const unset = () => {
    const jobs = Object.fromEntries(SESSION_JOBS.map((j) => [j, rung({ resolved: null, from: null, inherited: null, inheritedFrom: null, resolvedEffort: null, effortFrom: null, inheritedEffort: null, inheritedEffortFrom: null })])) as Record<SessionJob, ReturnType<typeof rung>>;
    return { offered: null, account: null, base: rung({ resolved: null, from: null, inherited: null, inheritedFrom: null, resolvedEffort: null }), jobs, kiro: KIRO };
  };

  it("says what an unset dial runs there, and names Kiro rather than Claude Code", () => {
    view = { ...unset(), models: kiroModels } as unknown as ReturnType<typeof settings>;
    render(<ModelsCard level={{ kind: "all" }} />);
    expect(screen.getAllByRole("button", { name: /Default \(Sonnet\)/ }).every((b) => !(b as HTMLButtonElement).disabled)).toBe(true);
    expect(screen.getByText(/sessions start on the newest Sonnet the Kiro\s+seat serves, or on the default Team seat maps\./)).toBeTruthy();
    expect(document.body.textContent).toMatch(/one in Settings\. Leave either unset/);
    expect(document.body.textContent).not.toMatch(/Claude Code/);
  });

  it("names Kiro where the seat can't be read, with the stored dials still in force", () => {
    view = { ...unset(), models: [] } as unknown as ReturnType<typeof settings>;
    render(<ModelsCard level={{ kind: "all" }} />);
    expect(screen.getByText(/Couldn.t read the model list from Kiro for Team seat\./)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/from the CLI|Claude Code/);
  });

  it("reads as accessible to axe with a Kiro row's picker open", async () => {
    view = { ...unset(), models: kiroModels } as unknown as ReturnType<typeof settings>;
    render(<ModelsCard level={{ kind: "all" }} />);
    fireEvent.click(screen.getAllByRole("button", { name: /Default \(Sonnet\)/ })[1]);
    await screen.findByRole("menu");
    expect(screen.getByText("Runs claude-opus-5.5 on Kiro now")).toBeTruthy();
    await expectAccessible(document.body, "ModelsCard");
  });
});
