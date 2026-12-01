import { lapseClosedTodoCredentials } from "./credential-lapse";
import { filerReach } from "./filer-reach";
import { LiveSession } from "./live-session";
import { log } from "./log";
import { setRouteStarts, type RouteStarts } from "./reach-run";
import { setRoleWakeStarts, type RoleWakeStarts } from "./role-wakes";
import { setAdopter } from "./runner-link";
import { sessionAccounts } from "./session-accounts";
import { endDosOnClosedTodo } from "./session-ending";
import { sessionLauncher, setSessionFactory } from "./session-launcher";
import { sessionRevives } from "./session-revives";
import { type LaunchManager, type SessionSpec, setLaunchManager } from "./session-spec";
import { PRODUCT_JOBS } from "./session-specs";
import { sessionStarts } from "./session-starts";
import { sessionTells } from "./session-tells";
import type { TodoClosedHook, TodoEditedHook } from "./store/bound/todo-writes";

/*
 * The session manager (AFK-5226, the close of AFK-5132's SM chain): what
 * makes a live session, and the wiring that hands each concern below it
 * what it calls above itself. Every concern is a module of its own, and
 * callers import the concern, never this module: the live sessions
 * (`live-sessions.ts`), starts (`session-starts.ts`), revives
 * (`session-revives.ts`), the session's core (`live-session.ts`) and its
 * ending (`session-ending.ts`) among them.
 *
 * Only the live-session map survives dev HMR, not the manager itself.
 * Persisting the manager pins every new session to the module version that
 * first created it, so spec/tool changes silently don't apply until a full
 * server restart (which is exactly how the client tools once went missing).
 */

class SessionManager {
  /**
   * What a role wake calls to start its session (AFK-5220): `role-wakes.ts`'s
   * seam. The starts it names moved below the manager (AFK-5224), but above
   * `role-wakes.ts`, which `reach-run.ts` loads, so it stays a seam.
   */
  readonly roleWakeStarts: RoleWakeStarts = {
    startProductSession: (...args) => sessionStarts.startProductSession(...args),
    launch: (...args) => sessionLauncher.launch(...args),
    jobSpec: (job, productId, sessionId) => PRODUCT_JOBS[job](productId, sessionId),
  };

  /**
   * How a live session is made. The manager's own paths — the route's
   * backstop and its put-back — are listener-and-timer machines over sessions
   * it built itself, and `LiveSession`'s `query` adapter is no help there:
   * `launch` and `revive` construct the object, so nothing outside can put a
   * scripted CLI behind one (AFK-183).
   *
   * One field, replaced wholesale, rather than an options bag threaded
   * through five start methods. A test swaps it, drops the spec factory it is
   * handed — a revived todo session's would build a real product spec off
   * disk — and returns a session on its own scripted CLI. Production never
   * touches it.
   */
  liveSession: (id: string, specFactory: () => Promise<SessionSpec>) => LiveSession = (
    id,
    specFactory,
  ) => new LiveSession(id, specFactory);

  /**
   * What a reach calls above it (AFK-5221): `reach-run.ts`'s seam. SM5
   * (AFK-5222) moved five, and SM7 (AFK-5224) took the Do claims off it.
   * What is left lives in modules above `reach-run.ts`, so stays a seam.
   */
  readonly routeStarts: RouteStarts = {
    revive: (record, wake) => sessionRevives.revive(record, wake),
    putWaitBack: (todoId, sessionId, wait) => sessionRevives.putWaitBack(todoId, sessionId, wait),
    windowHolding: (sessionId) => sessionAccounts.windowHolding(sessionId),
  };

  /**
   * What the launch specs and their hooks call above them (AFK-5218):
   * `session-spec.ts`'s seam, whose targets each reach that module back.
   */
  readonly launches: LaunchManager = {
    handOffDrafts: (...args) => filerReach.handOffDrafts(...args),
    reviving: (sessionId) => sessionRevives.reviving(sessionId),
    tellAsker: (...args) => sessionTells.tellAsker(...args),
  };
}

// A fresh manager per module load: what it holds that must be one across
// copies — the live map, and the claims and debts beside it (AFK-800,
// AFK-1117) — is on `globalThis`, and new sessions always launch with the
// current code. Existing LiveSessions keep
// running out of the shared map.
export const sessionManager = new SessionManager();

// A cell's word that a session's pod went (AFK-2624), heard by the newest
// copy's manager, as the close below is.
void import("./cells/sessions").then(({ onPodEnd }) => onPodEnd((end, move) => sessionRevives.podEnded(end, move))).catch((e) => log.error("session-manager", "a cell's word that a session's pod went won't be heard", e));

// Every close of a todo ends its live Dos (AFK-804) and takes it off the
// credentials that name it (AFK-11139). `store/bound/todo-writes.ts` calls this from
// whichever bundle the close runs in, and cannot import this module; the
// live map is on `globalThis`, so the newest copy's manager reaches it.
(globalThis as unknown as { __afkOnTodoClosed?: TodoClosedHook }).__afkOnTodoClosed = async (todo, closedBy) => {
  try {
    await lapseClosedTodoCredentials(todo);
  } catch (e) {
    log.error("credentials", `could not take ${todo.ref} off the credentials naming it after its close`, e);
  }
  await endDosOnClosedTodo(todo, closedBy);
};

// Every edit of a todo's words is told to its live Do (AFK-2732), from
// `store/bound/todo-writes.ts`'s seam, as a close is above.
(globalThis as unknown as { __afkOnTodoEdited?: TodoEditedHook }).__afkOnTodoEdited = async (todo, by) => {
  await sessionTells.noteTodoEdited(todo, by);
};

// What the launch specs and their hooks call on the manager (AFK-5218).
setLaunchManager(sessionManager.launches);
// What a role wake calls on the manager to start its session (AFK-5220).
setRoleWakeStarts(sessionManager.roleWakeStarts);
// What a reach calls on the manager to revive or claim a session (AFK-5221).
setRouteStarts(sessionManager.routeStarts);
// How a session is made (AFK-5224): `live-session.ts` sits above the launcher, so a test swaps the manager's field.
setSessionFactory({ liveSession: (id, specFactory) => sessionManager.liveSession(id, specFactory) });
// How a restarted server finds the sessions still running (AFK-659).
setAdopter(async (sessionId, link, busy) => await sessionStarts.adopt(sessionId, link, busy));
