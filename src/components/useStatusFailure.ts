"use client";

import { createContext, useContext } from "react";
import { readFailedLine } from "./Loading";

/**
 * Why the chrome's status read (`/api/status`, `StatusProvider`) failed its
 * first time, as `useDetail` reports it, until one succeeds (AFK-8508). Its
 * own context rather than the status's, so a test that stands a status in
 * for `useAppStatus` reads no failure.
 */
export const StatusFailureContext = createContext<string | null>(null);

/**
 * Why the status's first read failed, in `failureLine`'s words; null while
 * it is still on its way and once it has answered. A place that waits on the
 * status hands it to `Loading`, which then says so in place of Loading….
 */
export function useStatusFailure(): string | null {
  return useContext(StatusFailureContext);
}

/**
 * What a place that waits on the status says in a claim's place as words
 * rather than an element (a journey step, a bar's name): Loading…, or why
 * the first read failed.
 */
export function useStatusWaitWords(): string {
  const failure = useStatusFailure();
  return failure ? readFailedLine(failure, "afk's status") : "Loading…";
}
