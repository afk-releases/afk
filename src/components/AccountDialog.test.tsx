// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckReport } from "@/lib/account-check";
import { type AccountWithClients, ROLES_ANYWHERE_REFUSED_BY } from "@/lib/domain/clients";
import { expectAccessible } from "./test-a11y";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";

/** The reads that fail, by URL, where a test says (AFK-8509). */
const failing = new Map<string, () => Promise<Response>>();
/** The CA certificate's answer: whether the installation has made one. */
let caMade = true;

const report: CheckReport = {
  signedIn: true,
  error: null,
  refused: false,
  problems: ["claude-haiku-4-5 isn't served in eu-west-2."],
  rows: [
    { model: "claude-opus-4-5", usedBy: ["do", "verify"], mapped: "eu.anthropic.claude-opus-4-5", served: true, autoMode: true },
    { model: "claude-haiku-4-5", usedBy: ["todo kinds"], mapped: "eu.anthropic.claude-haiku-4-5", served: false, autoMode: null },
  ],
  checkedAt: new Date("2026-10-26T10:00:00.000").toISOString(),
};

/** What a Check's POST answers: sent `background`, the check as afk holds it (AFK-4711, AFK-7878); otherwise its report. */
function answered(init: { body?: unknown } | undefined, r: CheckReport) {
  return (init?.body as { background?: boolean } | undefined)?.background
    ? { ok: true, status: 202, data: { check: { state: "done", startedAt: r.checkedAt, endedAt: r.checkedAt, report: r } } }
    : { ok: true, status: 200, data: { report: r } };
}

vi.mock("@/lib/client-data", async (original) => ({
  ...(await original<typeof import("@/lib/client-data")>()),
  mutate: vi.fn(async (_url: string, init?: { body?: unknown }) => answered(init, report)),
  usePollCadence: vi.fn(() => 20),
}));
vi.mock("@/lib/live-client", () => ({ useLive: () => false }));

const { default: AccountDialog } = await import("./AccountDialog");

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => failing.get(url)?.() ?? (url === "/api/accounts/roles-anywhere-ca" && !caMade ? new Response("not found", { status: 404 }) : {
      ok: true,
      json: async () =>
        url === "/api/issuer"
          ? { issuer: "https://issuer.fixture.example" }
          : { models: [{ model: "claude-opus-4-5", usedBy: ["do", "verify"] }, { model: "claude-haiku-4-5", usedBy: ["todo kinds"] }] },
    })),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  failing.clear();
  caMade = true;
});

const account = {
  id: "a1",
  name: "Fixture Bedrock",
  provider: "bedrock",
  tokenPath: "",
  providerSettings: { region: "eu-west-2", roleArn: "arn:aws:iam::123456789012:role/afk-fixture" },
  modelMap: {},
  isDefault: false,
  tokenRefusedAt: null,
  holder: null,
  budgets: { daily: null, weekly: null, monthly: null },
  providerStop: null,
  clients: [{ id: "c1", name: "Acme", slug: "acme" }],
  products: [],
  inheriting: [],
} as unknown as AccountWithClients;

describe("A Claude account's dialog", () => {
  it("reads as accessible to axe, open to add a subscription (Q8)", async () => {
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Add a model account" })).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "Provider" })).toBeTruthy();
    await expectAccessible(document.body, "AccountDialog");
  });

  it("reads as accessible to axe, open to add a Foundry account with its model map (Q8)", async () => {
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Microsoft Foundry" }));
    expect(screen.getByPlaceholderText("e.g. northwind-claude")).toBeTruthy();
    expect(await screen.findByText("claude-opus-4-5")).toBeTruthy();
    expect(screen.getByRole("table")).toBeTruthy();
    await expectAccessible(document.body, "AccountDialog foundry");
  });

  it("reads as accessible to axe, open on a Check's report (Q8)", async () => {
    render(<AccountDialog mode={{ kind: "check", account }} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Check · Fixture Bedrock" })).toBeTruthy();
    expect(await screen.findByText(/Checked just now/)).toBeTruthy();
    expect(await screen.findByText("https://issuer.fixture.example")).toBeTruthy();
    await expectAccessible(document.body, "AccountDialog check");
  });

  it("asks a Bedrock account's Residency beside its Region, Geography by default (AFK-2152)", async () => {
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Amazon Bedrock" }));
    fireEvent.change(screen.getByPlaceholderText("e.g. eu-west-2"), { target: { value: "eu-west-2" } });
    expect(screen.getByRole("combobox", { name: "Residency" }).textContent).toContain("Geography");
    expect(screen.getByText(/Geography: the EU Regions\. A mapped model whose calls may go further is refused/)).toBeTruthy();
    await expectAccessible(document.body, "AccountDialog bedrock residency");
  });

  it("offers IAM Roles Anywhere's trust, this installation's CA certificate to download, and its hint (AFK-2634)", async () => {
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Amazon Bedrock" }));
    fireEvent.click(screen.getByRole("radio", { name: "IAM Roles Anywhere" }));
    for (const field of ["Trust anchor ARN", "Profile ARN", "Role ARN"]) expect(screen.getByRole("textbox", { name: field })).toBeTruthy();
    expect(screen.getByPlaceholderText("e.g. eu-west-2")).toBeTruthy();
    expect(screen.getByText("This installation's CA certificate")).toBeTruthy();
    const download = await screen.findByRole("button", { name: "Download" });
    expect(download.getAttribute("href")).toBe("/api/accounts/roles-anywhere-ca");
    expect(
      screen.getByText(
        "For an installation outside AWS whose organisation forbids long-lived keys. afk's own calls for this account's sessions run on it too, signed by afk's server as cell:hub account:<id>, the subject Check signs as, so they fail where Check's trade is refused.",
      ),
    ).toBeTruthy();
    // Nothing to paste: Add waits on the three ARNs and the Region alone.
    const add = screen.getByRole("button", { name: "Add" });
    expect(add.hasAttribute("disabled")).toBe(true);
    await expectAccessible(document.body, "AccountDialog bedrock roles anywhere");
  });

  it("lists the subjects a Roles Anywhere account's role must trust, from its Check (AFK-2634)", async () => {
    const { mutate } = await import("@/lib/client-data");
    vi.mocked(mutate).mockImplementationOnce((async (_url: string, init?: { body?: unknown }) => answered(init, { ...report, subjects: ["cell:hub account:a1", "cell:c9 account:a1"] })) as never);
    render(
      <AccountDialog
        mode={{ kind: "check", account: { ...account, providerSettings: { region: "eu-west-2", roleArn: "arn:aws:iam::123456789012:role/afk", trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/x", profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/y" } } }}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    expect(await screen.findByText("cell:c9 account:a1")).toBeTruthy();
    expect(screen.getAllByText("cell:hub account:a1")).toHaveLength(2);
    // What afk's own calls for its sessions run on (AFK-11303): the account itself, signed as the hub.
    expect(screen.getByText(/afk's own calls for this account's sessions run on it, signed by afk's server as/).textContent).toBe(
      "afk's own calls for this account's sessions run on it, signed by afk's server as cell:hub account:a1, as Check is, and fail wherever Check's trade is refused.",
    );
    // Not the keyless issuer's line: a Roles Anywhere account trusts no issuer.
    expect(screen.queryByText("https://issuer.fixture.example")).toBeNull();
  });

  it("points a role's refusal up to the subjects, which it draws above the Models table (AFK-6298)", async () => {
    const { mutate } = await import("@/lib/client-data");
    const error = `${ROLES_ANYWHERE_REFUSED_BY.role}. (Unable to assume role)`;
    vi.mocked(mutate).mockImplementationOnce((async (_url: string, init?: { body?: unknown }) =>
      answered(init, { ...report, signedIn: false, refused: true, error, problems: [], subjects: ["cell:hub account:a1"] })) as never);
    render(
      <AccountDialog
        mode={{ kind: "check", account: { ...account, providerSettings: { region: "eu-west-2", roleArn: "arn:aws:iam::123456789012:role/afk", trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/x", profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/y" } } }}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    const refusal = await screen.findByText(error);
    expect(error).toContain("the subjects shown above the Models table");
    const subjects = screen.getAllByText("cell:hub account:a1")[0];
    // A refused trade refuses afk's own calls for its sessions too (AFK-11303).
    expect(screen.getByText(/afk's own calls for this account's sessions run on it/).textContent).toBe(
      "afk's own calls for this account's sessions run on it, signed by afk's server as cell:hub account:a1, so they fail until the trade Check makes is let through.",
    );
    const table = screen.getByRole("table");
    const follows = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(subjects, table)).toBe(true);
    expect(follows(table, refusal)).toBe(true);
  });

  it("shows a stored Bedrock account's Residency on its Check, to change it there (AFK-2152)", async () => {
    render(
      <AccountDialog
        mode={{ kind: "check", account: { ...account, providerSettings: { ...account.providerSettings, residency: "in_region" } } }}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    expect(screen.getByRole("combobox", { name: "Residency" }).textContent).toContain("In-Region");
    expect(screen.getByText(/In-Region: eu-west-2 alone/)).toBeTruthy();
  });

  it("reads as accessible to axe, open to replace a token (Q8)", async () => {
    render(<AccountDialog mode={{ kind: "token", account: { ...account, provider: "subscription" } }} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Replace token · Fixture Bedrock" })).toBeTruthy();
    await expectAccessible(document.body, "AccountDialog token");
  });

  it("adds a Kiro account: its hint, API key, Region and Price per credit, the map filled by Kiro's naming, and Check's line (AFK-6738)", async () => {
    const { mutate } = await import("@/lib/client-data");
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Kiro" }));
    expect(screen.getByText("A Kiro seat's API key. Sessions run on kiro-cli.")).toBeTruthy();
    expect(screen.getByPlaceholderText("API key")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Price per credit" }) as HTMLInputElement).value).toBe("0.04");
    fireEvent.change(screen.getByPlaceholderText("Name, e.g. Acme"), { target: { value: "Dev Squad seat" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Region" }), { target: { value: "eu-central-1" } });
    fireEvent.change(screen.getByPlaceholderText("API key"), { target: { value: "ksk_standin_fixture_key" } });
    // Each of afk's models starts as the Kiro ID it runs as; Auto mode is Claude Code's, so the table has no such column.
    expect(((await screen.findAllByPlaceholderText("not mapped"))[0] as HTMLInputElement).value).toBe("claude-opus-4.5");
    expect(screen.queryByText("Auto mode")).toBeNull();
    // A draft's Check answers at once (AFK-7878); this one has already ended as it answers.
    vi.mocked(mutate).mockImplementationOnce((async (_url: string, init?: { body?: unknown }) =>
      answered(init, {
          signedIn: true,
          error: null,
          refused: false,
          problems: [],
          rows: [
            { model: "claude-opus-4-5", usedBy: ["do", "verify"], mapped: "claude-opus-4.5", served: true, autoMode: null, efforts: ["low", "high"] },
            { model: "claude-haiku-4-5", usedBy: ["todo kinds"], mapped: "claude-haiku-4.5", served: true, autoMode: null },
          ],
          checkedAt: new Date("2026-11-11T10:00:00.000").toISOString(),
      })) as never);
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText("Checked just now: Kiro accepted the key, 2 of 2 models served.")).toBeTruthy();
    expect(screen.getByText("Effort: low, high")).toBeTruthy();
    expect(vi.mocked(mutate).mock.calls.at(-1)?.[1]).toMatchObject({
      body: { background: true, provider: "kiro", apiKey: "ksk_standin_fixture_key", providerSettings: { region: "eu-central-1", creditPrice: "0.04" }, modelMap: { "claude-opus-4-5": "claude-opus-4.5" } },
    });
    await expectAccessible(document.body, "AccountDialog kiro");
  });

  /* AFK-6878: a stored account's map is edited from its Check, filled on Kiro
     with what the seat suggests, saved apart, and Checked again. The routes
     are a fake store the test owns: PATCH replaces its map, and Check answers
     from it, suggesting the seat's Opus where the map leaves opus out. */
  function fakeStore(account: AccountWithClients, map: Record<string, string>) {
    const store = { map: { ...map } };
    const rows = () =>
      ["opus", "sonnet", "haiku"].map((model) => ({ model, usedBy: ["do"], mapped: store.map[model] ?? null, served: store.map[model] ? true : null, autoMode: null }));
    const respond = async (url: string, init?: { method?: string; body?: unknown }) => {
      if (init?.method === "PATCH") {
        const asked = (init.body as { modelMap: Record<string, string> }).modelMap;
        store.map = Object.fromEntries(Object.entries(asked).filter(([, v]) => v.trim()));
        return { ok: true, status: 200, data: { accounts: [{ ...account, modelMap: store.map }] } };
      }
      if (!url.endsWith("/check")) return { ok: false, status: 404, data: { error: "not found" } };
      const suggested = store.map.opus ? undefined : { opus: "claude-opus-4.6" };
      return answered(init, { signedIn: true, error: null, refused: false, problems: [], rows: rows(), checkedAt: new Date("2026-11-13T08:00:00.000").toISOString(), ...(suggested ? { suggested } : {}) });
    };
    return { store, respond };
  }

  it("edits a stored Kiro account's map on its Check: the suggestion filled in, Save map, then Check again", async () => {
    const { mutate } = await import("@/lib/client-data");
    const stored = { sonnet: "claude-sonnet-4.5", haiku: "claude-haiku-4.5" };
    const kiroAccount = { ...account, name: "Fixture Kiro", provider: "kiro", providerSettings: { region: "eu-central-1", creditPrice: 0.04 }, modelMap: stored } as unknown as AccountWithClients;
    const { store, respond } = fakeStore(kiroAccount, stored);
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockImplementation(respond as never);
    let changed: AccountWithClients[] | null = null;
    render(<AccountDialog mode={{ kind: "check", account: kiroAccount }} onClose={() => {}} onSaved={() => {}} onChanged={(a) => (changed = a)} />);
    await screen.findByText("Checked just now: Kiro accepted the key, 2 of 3 models served.");
    const inputs = screen.getAllByPlaceholderText("not mapped") as HTMLInputElement[];
    expect(inputs.map((i) => i.value)).toEqual(["claude-opus-4.6", "claude-sonnet-4.5", "claude-haiku-4.5"]);
    expect(screen.getByText("The map isn't saved: Check reads the stored map until you save it.")).toBeTruthy();
    // Nothing is stored until Save map.
    expect(store.map).toEqual(stored);
    await expectAccessible(document.body, "AccountDialog kiro check");
    fireEvent.click(screen.getByRole("button", { name: "Save map" }));
    // The second Check reads the saved map from the store.
    await screen.findByText("Checked just now: Kiro accepted the key, 3 of 3 models served.");
    const saved = { ...stored, opus: "claude-opus-4.6" };
    expect(store.map).toEqual(saved);
    expect(changed!.map((a) => a.modelMap)).toEqual([saved]);
    expect(screen.queryByText("The map isn't saved: Check reads the stored map until you save it.")).toBeNull();
    expect((screen.getByRole("button", { name: "Save map" }) as HTMLButtonElement).disabled).toBe(true);
  });

  /* AFK-7346: a Kiro account's alias rows say what they follow, what afk moved them from, or who pinned them, in the
     UX manager's words (AFK-7671); a Check that moved an entry hands back the map as stored, and Save map pins only
     the rows a person changed. */
  it("says what each alias row follows, takes a Check's moved map as stored, and pins only what a person changed", async () => {
    const { mutate } = await import("@/lib/client-data");
    const kiroAccount = {
      ...account,
      name: "Fixture Kiro",
      provider: "kiro",
      providerSettings: { region: "eu-central-1", creditPrice: 0.04, pinned: { haiku: { by: "Laurence Hartgill", at: new Date("2026-11-16T09:00:00.000").toISOString() } } },
      modelMap: { sonnet: "claude-sonnet-4.5", haiku: "claude-haiku-4.5", "claude-opus-5-5": "claude-opus-5.5" },
    } as unknown as AccountWithClients;
    const stored = {
      modelMap: { sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-4.5", "claude-opus-5-5": "claude-opus-5.5" },
      pinned: { haiku: { by: "Laurence Hartgill", at: new Date("2026-11-16T09:00:00.000").toISOString() } },
      moved: { sonnet: { from: "claude-sonnet-4.5", at: new Date("2026-11-17T09:00:00.000").toISOString() } },
    };
    const row = (model: string, mapped: string | null) => ({ model, usedBy: ["do"], mapped, served: mapped ? true : null, autoMode: null });
    const sent: unknown[] = [];
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockImplementation((async (url: string, init?: { method?: string; body?: unknown }) => {
      if (init?.method === "PATCH") {
        sent.push(init.body);
        return { ok: true, status: 200, data: { accounts: [{ ...kiroAccount, modelMap: (init.body as { modelMap: Record<string, string> }).modelMap }] } };
      }
      return answered(init, {
        signedIn: true,
        error: null,
        refused: false,
        problems: [],
        rows: [row("sonnet", "claude-sonnet-5.5"), row("haiku", "claude-haiku-4.5"), row("fable", null), row("claude-opus-5-5", "claude-opus-5.5")],
        checkedAt: new Date("2026-11-17T09:00:00.000").toISOString(),
        catalogue: ["claude-sonnet-5.5", "claude-haiku-5.5", "claude-haiku-4.5", "claude-opus-5.5"].map((id) => ({ id, efforts: [] })),
        stored,
      });
    }) as never);
    render(<AccountDialog mode={{ kind: "check", account: kiroAccount }} onClose={() => {}} onSaved={() => {}} />);
    await screen.findByText(/Checked just now/);
    const inputs = () => (screen.getAllByPlaceholderText("not mapped") as HTMLInputElement[]).map((i) => i.value);
    // The map as stored after the Check's move, with nothing left unsaved.
    expect(inputs()).toEqual(["claude-sonnet-5.5", "claude-haiku-4.5", "", "claude-opus-5.5"]);
    expect((screen.getByRole("button", { name: "Save map" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Follows the newest Sonnet the seat serves")).toBeTruthy();
    expect(screen.getByText((_, el) => el?.textContent === "afk moved this from claude-sonnet-4.5 on 17 Nov 2026")).toBeTruthy();
    expect(screen.getByText(/^Pinned by Laurence on 16 Nov 2026/)).toBeTruthy();
    expect(screen.getByText("The seat serves no Fable")).toBeTruthy();
    // An ID's row says nothing of following.
    expect(screen.queryAllByText(/Follows the newest/)).toHaveLength(1);
    await expectAccessible(document.body, "AccountDialog kiro follow");

    fireEvent.click(screen.getByRole("button", { name: "Follow the newest for haiku" }));
    expect(screen.getByText("Follows the newest Haiku the seat serves once you save the map")).toBeTruthy();
    fireEvent.change(screen.getAllByPlaceholderText("not mapped")[0], { target: { value: "claude-sonnet-4.5" } });
    expect(screen.getByText(/^Pinned once you save the map/)).toBeTruthy();
    expect(inputs()).toEqual(["claude-sonnet-4.5", "claude-haiku-5.5", "", "claude-opus-5.5"]);
    fireEvent.click(screen.getByRole("button", { name: "Save map" }));
    await screen.findByText(/Checked just now/);
    expect(sent).toEqual([
      { modelMap: { sonnet: "claude-sonnet-4.5", haiku: "claude-haiku-5.5", "claude-opus-5-5": "claude-opus-5.5" }, pinned: ["sonnet"], followed: ["haiku"] },
    ]);
  });

  // AFK-10455: an account on a sign-in holds no key, so its Check names the sign-in.
  it("names a Kiro sign-in account's sign-in in its Check's line, and a Kiro key account's key", async () => {
    const { mutate } = await import("@/lib/client-data");
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockImplementation((async (_url: string, init?: { body?: unknown }) => answered(init, report)) as never);
    const signIn = { startUrl: "https://acme.awsapps.com/start", idcRegion: "us-east-1", profileName: "acme", by: "p1", at: "2026-11-26T00:00:00.000Z" };
    const signedIn = { ...account, name: "Fixture Kiro", provider: "kiro", providerSettings: { creditPrice: 0.04, signIn } } as unknown as AccountWithClients;
    render(<AccountDialog mode={{ kind: "check", account: signedIn }} onClose={() => {}} onSaved={() => {}} />);
    expect(await screen.findByText("Checked just now: Kiro accepted the sign-in, 1 of 2 models served.")).toBeTruthy();
    cleanup();
    const keyed = { ...signedIn, providerSettings: { region: "eu-central-1", creditPrice: 0.04 } } as unknown as AccountWithClients;
    render(<AccountDialog mode={{ kind: "check", account: keyed }} onClose={() => {}} onSaved={() => {}} />);
    expect(await screen.findByText("Checked just now: Kiro accepted the key, 1 of 2 models served.")).toBeTruthy();
  });

  it("closes a stored account's Check without saving an edited map", async () => {
    const { mutate } = await import("@/lib/client-data");
    const stored = { opus: "eu.anthropic.claude-opus-4-5" };
    const bedrock = { ...account, modelMap: stored } as AccountWithClients;
    const { store, respond } = fakeStore(bedrock, stored);
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockImplementation(respond as never);
    let closed = false;
    render(<AccountDialog mode={{ kind: "check", account: bedrock }} onClose={() => (closed = true)} onSaved={() => {}} />);
    await screen.findByText(/Checked just now/);
    fireEvent.change(screen.getAllByPlaceholderText("not mapped")[0], { target: { value: "global.anthropic.claude-opus-4-5" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(closed).toBe(true);
    expect(store.map).toEqual(stored);
  });

  /* AFK-7675: below `lg` each model is a row of its own, its field the row's width, wrapping its whole ID, and named
     for the row; Served and Auto mode lead with their head's word once Check answers. The roles keep it a table. */
  it("stacks each model's row, its field named for the row, wrapping the ID on one line and saying Served and Auto mode", async () => {
    const { mutate } = await import("@/lib/client-data");
    const stored = { opus: "global.anthropic.claude-opus-5-5-v1:0" };
    const bedrock = { ...account, modelMap: stored } as AccountWithClients;
    const { respond } = fakeStore(bedrock, stored);
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockImplementation(respond as never);
    render(<AccountDialog mode={{ kind: "check", account: bedrock }} onClose={() => {}} onSaved={() => {}} />);
    await screen.findByText(/Checked just now/);
    const table = screen.getByRole("table");
    expect(table.className).toContain("max-lg:block");
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["afk's model", "Amazon Bedrock model", "Served", "Auto mode"]);
    const field = screen.getByRole("textbox", { name: "Amazon Bedrock model for opus" }) as HTMLTextAreaElement;
    expect(field.tagName).toBe("TEXTAREA");
    expect(field.rows).toBe(1);
    expect(field.value).toBe("global.anthropic.claude-opus-5-5-v1:0");
    const opus = screen.getAllByRole("row")[1];
    expect(Array.from(opus.querySelectorAll("[role=cell]")).map((c) => c.textContent)).toEqual([
      "opusdo",
      expect.stringMatching(/^global\.anthropic\.claude-opus-5-5-v1:0/),
      "Served: Yes",
      "Auto mode: n/a",
    ]);
    await expectAccessible(document.body, "AccountDialog stacked");
    // The field holds one line: Enter adds none, and a paste's breaks go.
    expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(false);
    fireEvent.change(field, { target: { value: "arn:aws:bedrock:eu-west-2:123456789012:\napplication-inference-profile/fixture\r\n" } });
    expect(field.value).toBe("arn:aws:bedrock:eu-west-2:123456789012:application-inference-profile/fixture");
  });

  it("leaves a stacked row's Served and Auto mode out until Check answers", async () => {
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Amazon Bedrock" }));
    const field = await screen.findByRole("textbox", { name: "Amazon Bedrock model for claude-opus-4-5" });
    const cells = Array.from(field.closest("[role=row]")!.querySelectorAll("[role=cell]"));
    expect(cells.slice(2).map((c) => [c.textContent, c.className.includes("max-lg:hidden")])).toEqual([
      ["Served: —", true],
      ["Auto mode: —", true],
    ]);
  });

  /* AFK-4711: a stored account's Check answers at once and runs on in afk, so the dialog says it is checking and
     reads the check back until it ends; a dialog opened again while it runs (a reload, a second tab) joins it. */
  it("says it is checking, then reads the check's report back from afk", async () => {
    const { mutate } = await import("@/lib/client-data");
    const held = { state: "checking" as const, startedAt: new Date("2026-11-17T10:00:00.000").toISOString() };
    let ended = false;
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockResolvedValue({ ok: true, status: 202, data: { check: held } } as never);
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        reads.push(url);
        const check = ended ? { ...held, state: "done", endedAt: new Date("2026-11-17T10:00:40.000").toISOString(), report } : held;
        return new Response(JSON.stringify({ check }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    render(<AccountDialog mode={{ kind: "check", account }} onClose={() => {}} onSaved={() => {}} />);
    expect(await screen.findByText("Checking… a refused key can take a minute to say so.")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 60));
    expect(reads.filter((u) => u === "/api/accounts/a1/check").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Checked just now/)).toBeNull();
    ended = true;
    expect(await screen.findByText(/Checked just now/)).toBeTruthy();
    expect(screen.queryByText(/Checking…/)).toBeNull();
    expect(vi.mocked(mutate).mock.calls.map((c) => c[1])).toEqual([{ method: "POST", body: { background: true } }]);
  });

  it("unlocks Check and says so in afk's words when the check never reaches afk (AFK-4706)", async () => {
    const { mutate } = await import("@/lib/client-data");
    const real = await vi.importActual<typeof import("@/lib/client-data")>("@/lib/client-data");
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockImplementation(((url: string, opts: Parameters<typeof real.mutate>[1]) => real.mutate(url, opts)) as never);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<AccountDialog mode={{ kind: "check", account }} onClose={() => {}} onSaved={() => {}} />);
    // In the dialog, as role="alert", never the browser's alert() (AFK-11246).
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(screen.getByRole("dialog").contains(line)).toBe(true);
    expect(alert).not.toHaveBeenCalled();
    alert.mockRestore();
    expect(screen.queryByText(/Load failed/)).toBeNull();
    expect((screen.getByRole("button", { name: "Check" }) as HTMLButtonElement).disabled).toBe(false);
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockImplementation((async (_url: string, init?: { body?: unknown }) => answered(init, report)) as never);
  });

  /* AFK-11246: a Check's word stands until the read it starts lands, and a refused save reads in the dialog. */
  it("keeps Checking… on Check until the read of the check it started lands", async () => {
    const { mutate } = await import("@/lib/client-data");
    const held = { state: "checking" as const, startedAt: new Date("2026-11-17T10:00:00.000").toISOString() };
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockResolvedValue({ ok: true, status: 202, data: { check: held } } as never);
    let land = () => {};
    const landed = new Promise<void>((resolve) => (land = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await landed;
        const check = { ...held, state: "done", endedAt: new Date("2026-11-17T10:00:40.000").toISOString(), report };
        return new Response(JSON.stringify({ check }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    render(<AccountDialog mode={{ kind: "check", account }} onClose={() => {}} onSaved={() => {}} />);
    expect(await screen.findByRole("button", { name: "Checking…" })).toBeTruthy();
    expect(screen.queryByText(/Checked just now/)).toBeNull();
    land();
    expect(await screen.findByText(/Checked just now/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Checking…" })).toBeNull();
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockImplementation((async (_url: string, init?: { body?: unknown }) => answered(init, report)) as never);
  });

  it("reads a rename afk never got in the dialog, never in the browser's alert()", async () => {
    const { mutate } = await import("@/lib/client-data");
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    vi.mocked(mutate).mockResolvedValueOnce({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." } as never);
    const saved = vi.fn();
    render(<AccountDialog mode={{ kind: "rename", account }} onClose={() => {}} onSaved={saved} />);
    fireEvent.change(screen.getByDisplayValue("Fixture Bedrock"), { target: { value: "Fixture Bedrock EU" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const line = await screen.findByRole("alert");
    expect({ line: line.textContent, inDialog: screen.getByRole("dialog").contains(line), saved: saved.mock.calls.length, alerted: alert.mock.calls.length }).toEqual({ line: "afk couldn't be reached.", inDialog: true, saved: 0, alerted: 0 });
    expect(screen.getByRole("button", { name: "Rename" })).toBeTruthy();
    alert.mockRestore();
  });

  /* AFK-7875: a check that ends before the dialog subscribes sends its nudge to nobody, so the dialog reads it back
     at once rather than at the poll's minute, which is the cadence while the live channel is up. */
  it("reads a check that ended before the dialog subscribed at once, not at the poll's minute", async () => {
    const { mutate, usePollCadence } = await import("@/lib/client-data");
    const held = { state: "checking" as const, startedAt: new Date("2026-11-17T10:00:00.000").toISOString() };
    vi.mocked(usePollCadence).mockReturnValue(60_000);
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockResolvedValue({ ok: true, status: 202, data: { check: held } } as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const check = { ...held, state: "done", endedAt: new Date("2026-11-17T10:00:01.000").toISOString(), report };
        return new Response(JSON.stringify({ check }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    try {
      render(<AccountDialog mode={{ kind: "check", account }} onClose={() => {}} onSaved={() => {}} />);
      expect(await screen.findByText(/Checked just now/)).toBeTruthy();
    } finally {
      vi.mocked(usePollCadence).mockReturnValue(20);
    }
  });

  it("says a refused key is refused, in words, once the check read back ends", async () => {
    const { mutate } = await import("@/lib/client-data");
    const held = { state: "checking" as const, startedAt: new Date("2026-11-17T10:00:00.000").toISOString() };
    const refusal = "Bedrock refused this API key in eu-west-2.";
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockResolvedValue({ ok: true, status: 202, data: { check: held } } as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const check = { ...held, state: "done", endedAt: new Date("2026-11-17T10:01:00.000").toISOString(), report: { ...report, signedIn: false, refused: true, error: refusal, problems: [] } };
        return new Response(JSON.stringify({ check }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    render(<AccountDialog mode={{ kind: "check", account }} onClose={() => {}} onSaved={() => {}} />);
    expect(await screen.findByText(refusal)).toBeTruthy();
    expect(screen.getByText(/didn't accept the key/)).toBeTruthy();
  });

  it("leaves a subscription's Check as it was: no inputs and no Save map", async () => {
    const { mutate } = await import("@/lib/client-data");
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockImplementation((async (_url: string, init?: { body?: unknown }) => answered(init, report)) as never);
    render(<AccountDialog mode={{ kind: "check", account: { ...account, provider: "subscription", providerSettings: {} } }} onClose={() => {}} onSaved={() => {}} />);
    await screen.findByText(/Checked just now/);
    expect(screen.queryByPlaceholderText("not mapped")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save map" })).toBeNull();
  });

  /* AFK-7878: Add's Check on an account not yet stored answers at once too, by an id minted for the press, and the
     dialog reads it back by that id. afk hands how it ended over once, so a second read that finds nothing is not a
     lost check. */
  it("reads a draft's check back by the id it sent, and takes one that ended once", async () => {
    const { mutate } = await import("@/lib/client-data");
    const held = { state: "checking" as const, startedAt: new Date("2026-11-19T10:00:00.000").toISOString() };
    let ended = false;
    let handed = false;
    vi.mocked(mutate).mockReset();
    vi.mocked(mutate).mockResolvedValue({ ok: true, status: 202, data: { check: held } } as never);
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (!url.includes("?check=")) return new Response(JSON.stringify({ models: [] }), { status: 200, headers: { "content-type": "application/json" } });
        reads.push(url);
        const check = !ended ? held : handed ? null : { ...held, state: "done", endedAt: new Date("2026-11-19T10:00:40.000").toISOString(), report };
        if (ended) handed = true;
        return new Response(JSON.stringify({ check }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Kiro" }));
    fireEvent.change(screen.getByPlaceholderText("Name, e.g. Acme"), { target: { value: "Dev Squad seat" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Region" }), { target: { value: "eu-central-1" } });
    fireEvent.change(screen.getByPlaceholderText("API key"), { target: { value: "ksk_standin_fixture_key" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText("Checking… a refused key can take a minute to say so.")).toBeTruthy();
    const sent = vi.mocked(mutate).mock.calls[0][1] as { body: { background: boolean; checkId: string } };
    expect(sent.body.background).toBe(true);
    expect(sent.body.checkId).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => expect(reads.length).toBeGreaterThan(0));
    expect(new Set(reads)).toEqual(new Set([`/api/accounts/check?check=${sent.body.checkId}`]));
    ended = true;
    expect(await screen.findByText(/Checked just now/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 60));
    expect(screen.queryByText(/afk lost this check/)).toBeNull();
    expect(screen.queryByText(/Checking…/)).toBeNull();
  });
});

describe("reads that fail in the dialog (AFK-8509)", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));

  it.each(FAILURES)("fed $name, Add's Models table says why in its place, and draws the rows once a read answers", async ({ reply, words }) => {
    failing.set("/api/accounts/check", reply);
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Microsoft Foundry" }));
    expectFailureLine(await screen.findByText(`afk's models couldn't be read. ${words}`));
    expect(screen.queryByRole("table")).toBeNull();
    failing.clear();
    await aMinuteOn();
    expect(await screen.findByText("claude-opus-4-5")).toBeTruthy();
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });

  it.each(FAILURES)("fed $name, the CA certificate says why, not that none is made, and offers Download once a read answers", async ({ reply, words }) => {
    failing.set("/api/accounts/roles-anywhere-ca", reply);
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Amazon Bedrock" }));
    fireEvent.click(screen.getByRole("radio", { name: "IAM Roles Anywhere" }));
    expectFailureLine(await screen.findByText(`This installation's CA certificate couldn't be read. ${words}`));
    expect(screen.queryByText("Not made on this installation yet")).toBeNull();
    failing.clear();
    await aMinuteOn();
    expect(await screen.findByRole("button", { name: "Download" })).toBeTruthy();
  });

  it("still reads the CA certificate's 404 as Not made on this installation yet", async () => {
    caMade = false;
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Amazon Bedrock" }));
    fireEvent.click(screen.getByRole("radio", { name: "IAM Roles Anywhere" }));
    expect(await screen.findByText("Not made on this installation yet")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each(FAILURES)("fed $name, a keyless account's issuer says why beside its sentence, and fills in once a read answers", async ({ reply, words }) => {
    failing.set("/api/issuer", reply);
    // The Check on open still runs, as it does when the read fails first under load: its own "Checking…" is no waiting word of the issuer's (AFK-9344).
    const { mutate } = await import("@/lib/client-data");
    vi.mocked(mutate).mockImplementationOnce(() => new Promise(() => {}));
    render(<AccountDialog mode={{ kind: "check", account }} onClose={() => {}} onSaved={() => {}} />);
    expectFailureLine(await screen.findByText(`afk's issuer couldn't be read. ${words}`));
    // The issuer's waiting word goes once the read has failed: the sentence names afk's issuer instead.
    const sentence = screen.getByText(/^Your cloud trusts/).textContent;
    expect(sentence).not.toContain("…");
    expect(sentence).toContain("Your cloud trusts afk's issuer for the subject account:a1");
    failing.clear();
    await aMinuteOn();
    expect(await screen.findByText("https://issuer.fixture.example")).toBeTruthy();
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });
});
