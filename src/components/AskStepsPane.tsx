"use client";

import type { RefObject } from "react";
import type { AskOutput, Todo } from "@/lib/domain/todos";
import type { PersonState } from "@/lib/domain/person-state";
import { AskFindingBanner, AskOutcomes, AskSentBackLine, AskSteps, type AskDrafts, type AskFinding, type AskOutputSaver } from "./AskPane";
import { StateByline, StateControl, usePersonState } from "./AskState";
import { BlockedBox, BlockedOnYou } from "./AskStateBox";

/** What an open Ask's Done holds, which its pane keeps: the answers and outputs not yet saved, what Done last found, and Done itself. */
export interface AskDoneHold {
  drafts: RefObject<AskDrafts>;
  saveOutputs: AskOutputSaver;
  outputs?: AskOutput[];
  finding: AskFinding | null;
  setFinding: (finding: AskFinding | null) => void;
  checking: "done" | "anyway" | null;
  done: (anyway?: boolean) => Promise<void>;
}

/**
 * An open Ask's steps as its pane and its page draw them (AFK-864, AFK-14300):
 * its sent-back line in a pane, the steps headed by where its person stands
 * and the box while it is blocked, what Done found, and its outcomes. The
 * person it is blocked on reads whose it is and why above the steps, read
 * only, and presses Done my part alone.
 */
export function AskStepsPane({ todo, page, steers, sentBackOutput, person: read, ask }: { todo: Todo; page: boolean; steers: boolean; sentBackOutput?: string; person: PersonState | null; ask: AskDoneHold }) {
  const { person, setPerson, statePatch, onYou, sendBackAt, sendBack } = usePersonState(todo, read);
  const send = steers ? statePatch : null;
  const state = onYou
    ? { control: <StateByline person={person!} /> }
    : { control: <StateControl todo={todo} person={person} mode="ask" send={send} onSaved={setPerson} onSendBack={sendBack} />, box: <BlockedBox todo={todo} person={person} mode="ask" send={send} onSaved={setPerson} /> };
  return (
    <>
      {!page && <AskSentBackLine todo={todo} output={sentBackOutput} />}
      {onYou && <BlockedOnYou person={person!} send={statePatch} onSaved={setPerson} />}
      <AskSteps todo={todo} onFinding={ask.setFinding} drafts={ask.drafts} saveOutputs={ask.saveOutputs} outputs={ask.outputs} finding={ask.finding} readOnly={onYou} state={state} />
      {/* What Done found, just above the row it was pressed in (AFK-864). */}
      {ask.finding && <AskFindingBanner finding={ask.finding} closing={ask.checking === "anyway"} onCloseAnyway={() => void ask.done(true)} />}
      {steers && !onYou && <AskOutcomes todo={todo} busy={ask.checking !== null} onDone={() => void ask.done()} sendBackAt={sendBackAt} />}
    </>
  );
}
