import type { AskStep, Todo } from "../domain/todos";
import { log } from "../log";
import { getClient } from "../store/bound/clients";
import { getProduct } from "../store/bound/products";
import { askTeamIds, getTeam, listTeams, lockTeam } from "../store/bound/teams";
import type { StoredTeam } from "../store/teams";
import { askJudgeFor, askRefusal, judgeAsk } from "./ask-judge";
import { proposedTeam, teamNamed } from "./file";

/**
 * An Ask and its team (AFK-14303), as `file_ask` and `show_ask_working`
 * take them: the team an Ask names, from its product's client, and the
 * judge every Ask's steps go through before anything is written.
 */

/** The client's teams, for the product an Ask is on. */
async function teamsFor(productId: string): Promise<{ teams: StoredTeam[]; client: string; clientId: string }> {
  const product = await getProduct(productId);
  if (!product) throw new Error(`no product ${productId}`);
  return { teams: await listTeams(product.clientId), client: (await getClient(product.clientId))?.name ?? "this client", clientId: product.clientId };
}

/** The team an Ask names, or null where it names none; refused where its product's client has no team of that name, naming the teams it has. */
export async function askTeamOf(productId: string, name: string | undefined): Promise<StoredTeam | null> {
  if (!name) return null;
  const { teams, client, clientId } = await teamsFor(productId);
  const known = teams.some((t) => t.name.trim().toLowerCase() === name.trim().toLowerCase());
  return teamNamed(teams, name, client, { rule: "an ask names only a team afk knows", proposed: !known && (await proposedTeam(clientId, name)) });
}

/**
 * What `fileHold` takes of the team an Ask names: its id, and the lock the
 * filing takes on it in its own transaction (AFK-14415's race), so a team
 * removed meanwhile files nothing. Nothing where it names none.
 */
export function askTeamParts(team: StoredTeam | null): { askTeamId?: string; before?: () => Promise<void> } {
  if (!team) return {};
  const before = async () => {
    if (!(await lockTeam(team.id))) throw new Error(`${team.name} was removed while this ask was being filed, so nothing was filed. Ask a person which team the act is for now (ask_questions), or file it naming no team.`);
  };
  return { askTeamId: team.id, before };
}

/** What file_ask says of the team the Ask names, where it names one. */
export function askTeamSaid(team: StoredTeam | null): { team?: string } {
  return team ? { team: team.name } : {};
}

/** Put an Ask's steps to the judge before anything is written, and throw its refusal, naming file_request where the Ask reaches a team. */
export async function judgeAskOrRefuse(a: {
  sessionId: string;
  productId: string;
  title: string;
  body: string | undefined;
  steps: AskStep[];
  team: StoredTeam | null;
  filing: "filed" | "rewritten";
  /** A click op on afk's own Settings, whose one step afk words: never judged. */
  settings: boolean;
}): Promise<void> {
  if (a.settings) return;
  const { teams } = await teamsFor(a.productId);
  const judged = { title: a.title, body: a.body ?? "", steps: a.steps, team: a.team?.name ?? null, teams: teams.map((t) => ({ name: t.name, products: t.products.map((p) => p.name) })) };
  const verdict = await judgeAsk(judged, askJudgeFor(a.sessionId, a.productId), () => {});
  if (verdict.ok) return;
  log.info("asks", `the judge refused an ask ${a.filing === "filed" ? "filing" : "rewrite"} by ${a.sessionId}, "${a.title}": ${verdict.why}`);
  throw new Error(askRefusal(verdict, a.filing));
}

/** show_ask_working's new steps, put to the judge before any write, as the Ask's own title, body and team read; nothing where no steps are new. */
export async function judgeAskRewrite(a: { sessionId: string; productId: string; ask: Todo; steps: AskStep[] | null; settings: boolean }): Promise<void> {
  if (!a.steps) return;
  const teamId = (await askTeamIds([a.ask.id])).get(a.ask.id);
  const team = teamId ? await getTeam(teamId) : null;
  await judgeAskOrRefuse({ sessionId: a.sessionId, productId: a.productId, title: a.ask.title, body: a.ask.body, steps: a.steps, team, filing: "rewritten", settings: a.settings });
}
