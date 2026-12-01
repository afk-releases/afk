import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  COMMAND_MAX,
  COMMAND_THEN_MAX,
  commandMoveOf,
  formatCommandRouted,
  formatCommandOutcome,
  REQUEST_COMMAND_DESCRIPTION,
  REQUEST_COMMAND_ON_A_HUB,
  REQUEST_COMMAND_ON_A_HUB_WITHOUT_TERMINALS,
  requestCommandDescription,
  requestCommandSchema,
  validateRequestCommand,
} from "./command";
import { commandFieldsRefusal, commandQuestion } from "../command-card";
import type { RequestCommandInput } from "../session-channels";

/**
 * `request_command` at the two seams the tool owns: what it refuses, and what
 * the session reads back.
 *
 * The refusals carry the weight here. "Placing never runs anything" is a
 * promise made on a card to a person, and every one of these is a way that
 * promise could be broken by a session writing in good faith.
 */

const schema = z.object(requestCommandSchema);

function call(over: Partial<RequestCommandInput> = {}): RequestCommandInput {
  return {
    title: "Add the Pushover token to Key Vault",
    why: "The contact point reads its token from Key Vault, and only you hold the token.",
    command: "az keyvault secret set --vault-name kv --name tok --value ''",
    ...over,
  };
}

describe("validateRequestCommand", () => {
  it("accepts an ordinary one-line command", () => {
    expect(() => validateRequestCommand(call())).not.toThrow();
  });

  it("refuses a newline, naming it", () => {
    expect(() => validateRequestCommand(call({ command: "cd /tmp\nrm -rf x" }))).toThrow(
      /a newline at position 7/,
    );
  });

  it("refuses a carriage return, which a shell takes for Enter just as readily", () => {
    expect(() => validateRequestCommand(call({ command: "echo hi\rwhoami" }))).toThrow(
      /a carriage return/,
    );
  });

  it("refuses an escape, which is a line-editor instruction and not text", () => {
    // What this guards is subtler than Enter: an escape sequence placed at a
    // prompt does whatever the `.zshrc` on the other end says it does.
    expect(() => validateRequestCommand(call({ command: "echo [200~x" }))).toThrow(/\\x1b/);
  });

  it("refuses a tab, because the card promises what you read is what is there", () => {
    expect(() => validateRequestCommand(call({ command: "echo\tone" }))).toThrow(/a tab/);
  });

  it("says why, so the retry is not a guess", () => {
    expect(() => validateRequestCommand(call({ command: "a\nb" }))).toThrow(
      /must never run one[\s\S]*ask for a script to be run/,
    );
  });

  it("takes a cursor inside the command", () => {
    expect(() => validateRequestCommand(call({ cursor: 1 }))).not.toThrow();
  });

  it("takes a cursor at the very start of the command", () => {
    const command = "whoami";
    expect(() => validateRequestCommand(call({ command, cursor: command.length }))).not.toThrow();
  });

  it("refuses a cursor past the start of the command", () => {
    expect(() => validateRequestCommand(call({ command: "whoami", cursor: 7 }))).toThrow(
      /cursor is 7 but the command is 6 characters/,
    );
  });
});

describe("the schema", () => {
  it("wants a title, a why and a command", () => {
    expect(schema.safeParse({ command: "whoami" }).success).toBe(false);
  });

  it("names the overshoot rather than only the maximum", () => {
    const over = schema.safeParse(call({ command: "x".repeat(COMMAND_MAX + 12) }));
    expect(over.success).toBe(false);
    expect(z.treeifyError(over.error!).properties?.command?.errors[0]).toMatch(/trim 12/);
  });

  it("refuses a negative cursor, which counts back from nowhere", () => {
    expect(schema.safeParse(call({ cursor: -1 })).success).toBe(false);
  });

  it("leaves repo out, because most commands belong to no repo", () => {
    expect(schema.safeParse(call()).success).toBe(true);
  });

  // AFK-6414: the step after the run, and whether the session wants a paste.
  it("takes then up to the title's cap and paste_back as a boolean, both optional", () => {
    expect(schema.safeParse(call({ then: "x".repeat(COMMAND_THEN_MAX), paste_back: true })).success).toBe(true);
    expect(COMMAND_THEN_MAX).toBe(100);
    const over = schema.safeParse(call({ then: "x".repeat(COMMAND_THEN_MAX + 3) }));
    expect(z.treeifyError(over.error!).properties?.then?.errors[0]).toMatch(/trim 3/);
    expect(schema.safeParse({ ...call(), paste_back: "yes" }).success).toBe(false);
  });

  it("tells the session the step after the run goes in then, and paste_back is only for output with no secret", () => {
    const shape = z.toJSONSchema(schema) as { properties: Record<string, { description?: string }> };
    expect(shape.properties.then.description).toMatch(/never `why` or the title/);
    expect(shape.properties.why.description).toMatch(/Hidden once the terminal opens/);
    expect(shape.properties.paste_back.description).toMatch(/no secret in it/);
    expect(REQUEST_COMMAND_DESCRIPTION).toMatch(/goes in `then`[\s\S]*NEVER in `why`[\s\S]*nor in the title/);
    expect(REQUEST_COMMAND_DESCRIPTION).toMatch(/`paste_back`[\s\S]*only for output with no secret in it/);
  });
});

describe("formatCommandOutcome", () => {
  it("tells a session that ran to verify the effect itself", () => {
    const out = JSON.parse(formatCommandOutcome({ ran: true }));
    expect(out.ran).toBe(true);
    expect(out.note).toMatch(/verify the effect yourself/);
    // The whole promise, in the result: nothing here is terminal output.
    expect(out.note).toMatch(/never will/);
  });

  it("tells a session that did not run that nothing changed", () => {
    const out = JSON.parse(formatCommandOutcome({ ran: false }));
    expect(out.ran).toBe(false);
    expect(out.note).toMatch(/Nothing changed/);
  });

  it("carries the human's words under their own key, never as the steer", () => {
    // `note` is steering on every other tool of this surface; the user's own
    // words get `said`, so a session never has to work out which kind it has.
    const out = JSON.parse(formatCommandOutcome({ ran: false, note: "no such vault" }));
    expect(out.said).toBe("no such vault");
    expect(out.note).toMatch(/did not run it/);
  });

  it("says nothing extra when nothing was typed", () => {
    expect(JSON.parse(formatCommandOutcome({ ran: true })).said).toBeUndefined();
  });

  it("no longer says nothing shows what it printed once a paste came back (AFK-6414)", () => {
    const out = JSON.parse(formatCommandOutcome({ ran: true, note: "hello\nworld" }));
    expect(out.said).toBe("hello\nworld");
    expect(out.note).not.toMatch(/nothing here says what it printed/);
    expect(out.note).toMatch(/verify the effect yourself/);
  });
});

/* What a hub's sessions are told of the terminal's kube contexts (AFK-4805). */
describe("request_command's description and the shell's kube contexts", () => {
  beforeEach(() => {
    process.env.AFK_SHELL_IMAGE = "zot/afk/shell@sha256:0";
  });
  afterEach(() => {
    delete process.env.AFK_SHELL_CONTEXTS;
    delete process.env.AFK_SHELL_IMAGE;
  });

  it("names the contexts the hub declares, and says the first kubectl call signs the person in", () => {
    process.env.AFK_SHELL_CONTEXTS = "alpha,beta";
    const d = requestCommandDescription(true);
    expect(d.startsWith(REQUEST_COMMAND_DESCRIPTION + REQUEST_COMMAND_ON_A_HUB)).toBe(true);
    expect(d).toContain("kube contexts, `alpha` and `beta`, so a card runs `kubectl --context alpha …` with no setup command before it");
    expect(d).toContain("first kubectl call in a shell with no sign-in shows them a device code on the terminal and signs them in");
  });

  it("says one context as one", () => {
    expect(requestCommandDescription(true, ["alpha"])).toContain("kube context, `alpha`, so");
  });

  it("says which repos the pod holds, that nothing outlives it, and that dependent steps go in one script (AFK-6289)", () => {
    const d = requestCommandDescription(true, []);
    expect(d).toContain("`repo` brings only that repo into the pod, at `~/<product slug>/<repo>`; omit it and every repo of the product comes in");
    expect(d).toContain("the pod holds no GitHub credential or SSH key, so nothing clones from GitHub there either");
    expect(d).toContain("The home is in memory, so a file, a clone or a sign-in one command made is gone once the pod idles out");
    expect(d).toContain("no command relies on what an earlier one left");
    expect(d).toContain("Steps that depend on each other go in one script, landed in the product's repo and placed as one command, which makes whatever state it needs and stops at the first step that fails.");
    expect(requestCommandDescription(false)).not.toContain("SSH key");
  });

  it("says a card goes into the open terminal at its place, and never relies on what an earlier card left there (AFK-6420)", () => {
    const d = requestCommandDescription(true, []);
    expect(d).toContain("A card goes into the user's terminal already open at its place, its product and repo, when that terminal is at an empty prompt");
    expect(d).toContain("it never relies on them, since the user answers cards in any order and their terminals close after an hour idle.");
    expect(requestCommandDescription(false)).not.toContain("already open at its place");
  });

  it("tells sessions on a hub with no image for terminals that the person runs it on their own computer, with no repo brought in (AFK-8592)", () => {
    delete process.env.AFK_SHELL_IMAGE;
    process.env.AFK_SHELL_CONTEXTS = "alpha";
    const d = requestCommandDescription(true);
    expect(d).toBe(REQUEST_COMMAND_DESCRIPTION + REQUEST_COMMAND_ON_A_HUB_WITHOUT_TERMINALS);
    expect(d).toContain("they copy the command and run it in a terminal on their own computer, which afk knows nothing about");
    expect(d).toContain("No repo is brought in and none of the hub's tools are there, so `repo` only names where the command belongs");
    expect(d).not.toContain("a pod of theirs");
    expect(d).not.toContain("kube context");
    expect(requestCommandDescription(true, [], true)).toBe(REQUEST_COMMAND_DESCRIPTION + REQUEST_COMMAND_ON_A_HUB);
    expect(requestCommandDescription(false, [], false)).toBe(REQUEST_COMMAND_DESCRIPTION);
  });

  it("is unchanged on a hub that declares none, and off a hub", () => {
    expect(requestCommandDescription(true)).toBe(REQUEST_COMMAND_DESCRIPTION + REQUEST_COMMAND_ON_A_HUB);
    process.env.AFK_SHELL_CONTEXTS = "alpha,beta";
    expect(requestCommandDescription(false)).toBe(REQUEST_COMMAND_DESCRIPTION);
  });
});

/* AFK-7220: off-turn, a command says why the act is the user's and what was
   tried, and goes to the ops manager first. */
describe("an off-turn command's two fields and its route", () => {
  it("takes why_yours and tried, and a call from before them still parses", () => {
    expect(schema.safeParse(call()).success).toBe(true);
    expect(schema.safeParse(call({ why_yours: "Always the user's own hand: unseal keys", tried: "No key reaches it" })).success).toBe(true);
    expect(schema.safeParse(call({ why_yours: "x".repeat(401) })).success).toBe(false);
  });

  it("refuses without either, naming each one missing", () => {
    expect(commandFieldsRefusal({})).toMatch(/needs why_yours and tried, and this call has no why_yours and no tried\./);
    expect(commandFieldsRefusal({ why_yours: "a wall" })).toMatch(/this call has no tried\./);
    expect(commandFieldsRefusal({ tried: "routes 1 to 3" })).toMatch(/this call has no why_yours\./);
    expect(commandFieldsRefusal({ why_yours: " ", tried: "x" })).toMatch(/no why_yours/);
    expect(commandFieldsRefusal({ why_yours: "a wall", tried: "routes 1 to 3" })).toBeNull();
    expect(commandFieldsRefusal({})).toMatch(/Nothing was stored or sent/);
  });

  it("is the ops manager's question: its title, the three moves, kind ops, and the call", () => {
    const q = commandQuestion({ ...call({ why_yours: "w", tried: "t" }), productId: "p", ref: "AFK-1" });
    expect(q.question).toBe("Add the Pushover token to Key Vault");
    expect(q.kind).toBe("ops");
    expect(q.options.map((o) => o.label)).toEqual(["Answered from a route", "Sourced a tool or identity", "Your own act"]);
    expect(q.options.some((o) => o.recommended)).toBe(false);
    expect(q.command).toMatchObject({ command: call().command, whyYours: "w", tried: "t", productId: "p", ref: "AFK-1" });
  });

  it("carries then and paste_back to the ops manager, so its forward stores them (AFK-6414)", () => {
    const q = commandQuestion({ ...call({ why_yours: "w", tried: "t", then: "Paste it back", paste_back: true }), productId: "p", ref: "AFK-1" });
    expect(q.command).toMatchObject({ then: "Paste it back", pasteBack: true });
    expect(commandQuestion({ ...call(), productId: "p", ref: null }).command).not.toHaveProperty("pasteBack");
  });

  it("reads which move an answer took, with its words", () => {
    expect(commandMoveOf("Answered from a route, 3 pods")).toEqual({ route: "answered", answer: "3 pods" });
    expect(commandMoveOf("Sourced a tool or identity")).toEqual({ route: "sourced" });
    expect(commandMoveOf("Your own act, run it with your kubeconfig")).toEqual({ route: "own", answer: "run it with your kubeconfig" });
    expect(commandMoveOf("just words")).toEqual({ route: "answered", answer: "just words" });
  });

  it("tells a Do to park and anyone else to end its turn", () => {
    expect(JSON.parse(formatCommandRouted({ route: "placed" }, true)).note).toMatch(/wait_for\(\{ sitting: true \}\)/);
    expect(JSON.parse(formatCommandRouted({ route: "placed" }, false)).note).toMatch(/end your turn/);
    expect(JSON.parse(formatCommandRouted({ route: "with_ops" }, true)).note).toMatch(/wait_for\(\{ role: true \}\)/);
    expect(JSON.parse(formatCommandRouted({ route: "own", answer: "do it" }, true))).toMatchObject({ ran: false, route: "own", answeredBy: "the ops manager", answer: "do it" });
  });

  it("says in the description that off-turn it needs both fields and goes to the ops manager first", () => {
    expect(REQUEST_COMMAND_DESCRIPTION).toMatch(/In a turn they did not start, give `why_yours`/);
    expect(REQUEST_COMMAND_DESCRIPTION).toMatch(/the ops manager's own call needs neither/);
    expect(REQUEST_COMMAND_DESCRIPTION).toMatch(/the command goes to it first, as a `hand` question does/);
  });
});
