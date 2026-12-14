import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT } from "./imports";

/**
 * The cluster-base bundle still runs its RBAC checks (AFK-10812).
 *
 * `terraform-deliverer-check.sh`, `staging-restarter-check.sh`,
 * `pg-backup-taker-check.sh` (AFK-12382), `pg-replica-tools-check.sh`
 * (AFK-14112) and `node-upgrader-check.sh` (AFK-13696) read what the
 * terraform deliverer, the hub's server, the soak's restarter, afk-pg's
 * backup taker, replica restarter and slot keeper and the node upgrader
 * reach on the bundle's cluster, and fail a `hub-bundle` delivery where one
 * reaches more. Each is listed, but `deploy/cluster-base/install.sh`, which runs
 * them, holds the whole bundle, so listing it would hold every bundle change.
 * So this guard holds the calls instead: install.sh's check mode
 * (AFK-10839), the block under `if checking; then` before the script renders
 * or applies anything, is the block below once comments and blank lines are
 * set aside, and install.sh says it has a check mode (`declare_check`, at the
 * top level), and `deploy/delivery.sh`'s `checking` and `declare_check` are
 * the functions below, beside its read of the mode (AFK-11020), so afk's
 * verify runs that block after every bundle delivery, one whose change set
 * read empty included. A change to any of them fails here until this file
 * says the same, and this file sits under `src/lib/guardrails/**`, so that
 * change waits for the Security lead.
 *
 * The rest of the route, from afk reading `### afk-check` to a failed check
 * failing the delivery, and the cell's fence's check modes, are
 * verify-check.test.ts's.
 */

const INSTALL = "deploy/cluster-base/install.sh";
const DELIVERY = "deploy/delivery.sh";

/** install.sh's check mode, as code: what it runs and in what order. */
export const CHECK_BLOCK = `if checking; then
  swept=()
  while read -r ns what; do
    case "$what" in Role/afk-deliver-terraform|RoleBinding/afk-deliver-terraform) ;; *) continue ;; esac
    [[ " \${swept[*]-} " == *" $ns "* ]] || swept+=("$ns")
  done <<< "\${AFK_DELIVERY_REMOVES:-}"
  if [ -n "\${AFK_TERRAFORM_JOB_NAMESPACES:-}\${AFK_TERRAFORM_STATE_NAMESPACES:-}\${swept[*]-}" ]; then
    "$DIR/terraform-deliverer-check.sh" "$INST" \${swept[@]+"\${swept[@]}"}
  else
    echo "· the terraform deliverer: hub.env names no job or state namespace and the delivery removed no Role, so there is nothing to read"
  fi
  if [ "\${AFK_STAGING_READER:-}" = true ]; then
    hub_ns=$(k get namespace afk --ignore-not-found -o name)
    if [ -n "$hub_ns" ]; then
      "$DIR/staging-restarter-check.sh" "$CTX"
    else
      echo "· no namespace afk yet, so the soak's restarter has no Role to read"
    fi
  fi
  if [ "\${AFK_PG_BACKUP_TAKER:-}" = true ]; then
    hub_ns=$(k get namespace afk --ignore-not-found -o name)
    if [ -n "$hub_ns" ]; then
      "$DIR/pg-backup-taker-check.sh" "$CTX"
    else
      echo "· no namespace afk yet, so afk-pg's backup taker has no Role to read"
    fi
  fi
  if [ "\${AFK_PG_REPLICA_TOOLS:-}" = true ]; then
    hub_ns=$(k get namespace afk --ignore-not-found -o name)
    if [ -n "$hub_ns" ]; then
      "$DIR/pg-replica-tools-check.sh" "$CTX"
    else
      echo "· no namespace afk yet, so afk-pg's replica tools have no Role to read"
    fi
  fi
  if [ "\${AFK_NODE_UPGRADER:-}" = true ]; then
    upgrade_ns=$(k get namespace system-upgrade --ignore-not-found -o name)
    if [ -n "$upgrade_ns" ]; then
      "$DIR/node-upgrader-check.sh" "$CTX"
    else
      echo "· no namespace system-upgrade yet, so the node upgrader has no Role to read"
    fi
  fi
  exit 0
fi`;

/** delivery.sh's two functions the check mode stands on. */
export const DELIVERY_FUNCTIONS = `checking() { [ "$AFK_DELIVERY_MODE" = check ]; }
declare_check() {
  [ "$AFK_DELIVERY_MODE" = diff ] && printf '### afk-check\\n' >&3
  return 0
}`;

/** delivery.sh's read of the mode, which sends a check mode's stdout where afk reads it and refuses any other. */
export const DELIVERY_MODE = `AFK_DELIVERY_MODE="\${AFK_DELIVERY_MODE:-apply}"
case "$AFK_DELIVERY_MODE" in
  diff) exec 3>&1 1>&2 ;;   # every other line the script prints goes to stderr
  apply|check) exec 3>&1 ;;
  *) echo "AFK_DELIVERY_MODE is diff, apply or check, not $AFK_DELIVERY_MODE" >&2; exit 2 ;;
esac`;

/** A script's lines with comments and blank lines set aside. */
export function code(text: string): string[] {
  return text.split("\n").filter((l) => l.trim() !== "" && !/^\s*#/.test(l));
}

/** The lines from `start` to the `fi` or `}` that closes it at the same indent, or null. */
function blockAt(lines: string[], at: number): string[] | null {
  const indent = /^\s*/.exec(lines[at])![0];
  const close = lines[at].trimStart().startsWith("if ") ? `${indent}fi` : `${indent}}`;
  if (lines[at].trimEnd().endsWith("}")) return [lines[at]];
  for (let i = at + 1; i < lines.length; i++) if (lines[i] === close) return lines.slice(at, i + 1);
  return null;
}

/** What is wrong with install.sh's check mode, given install.sh's and delivery.sh's text. */
export function checkFaults(install: string, delivery: string): string[] {
  const faults: string[] = [];
  const lines = code(install);
  const starts = lines.map((l, i) => [l, i] as const).filter(([l]) => /^\s*if checking; then$/.test(l));
  if (starts.length !== 1) faults.push(`${INSTALL} has ${starts.length} \`if checking; then\` blocks, not one`);
  else {
    const [line, at] = starts[0];
    const block = blockAt(lines, at);
    if (line !== "if checking; then") faults.push(`${INSTALL}'s check mode sits inside another block`);
    if (!block || block.join("\n") !== CHECK_BLOCK) faults.push(`${INSTALL}'s check mode isn't the block this guard holds`);
    // Before the first thing the script refuses, renders or applies, so nothing runs ahead of it.
    const first = lines.findIndex((l) => /^\s*(refuse_direct|manifest|h |k apply|applying)\b/.test(l));
    if (first !== -1 && first < at) faults.push(`${INSTALL} acts at "${lines[first].trim()}" before its check mode`);
  }
  if (!lines.includes("declare_check")) faults.push(`${INSTALL} no longer says it has a check mode: no top-level \`declare_check\``);
  const defs = code(delivery);
  const fn = (name: string) => {
    const at = defs.findIndex((l) => l.startsWith(`${name}() {`));
    return at === -1 ? [] : (blockAt(defs, at) ?? []);
  };
  if ([...fn("checking"), ...fn("declare_check")].join("\n") !== DELIVERY_FUNCTIONS) {
    faults.push(`${DELIVERY}'s checking and declare_check aren't the functions this guard holds`);
  }
  return [...faults, ...modeFaults(defs)];
}

/** What is wrong with delivery.sh's read of the mode, given its lines as code. */
function modeFaults(defs: string[]): string[] {
  const read = code(DELIVERY_MODE);
  const at = defs.indexOf(read[0]);
  const held = at !== -1 && defs.slice(at, at + read.length).join("\n") === read.join("\n");
  const sets = defs.filter((l) => /^\s*AFK_DELIVERY_MODE=/.test(l)).length;
  return held && sets === 1 ? [] : [`${DELIVERY}'s read of the mode isn't the one this guard holds`];
}

describe("the cluster-base bundle still runs its RBAC checks (AFK-10812)", () => {
  const install = readFileSync(path.join(ROOT, INSTALL), "utf8");
  const delivery = readFileSync(path.join(ROOT, DELIVERY), "utf8");

  it("runs every check in its check mode, before anything else, and says it has one", () => {
    expect(checkFaults(install, delivery)).toEqual([]);
  });

  it("passes a change to the comments alone", () => {
    const reworded = install.replace(/^# The check mode .*$/m, "# Reworded.").replace(/^(\s*)# Not found reads empty.*$/m, "$1# Reworded too.");
    expect(checkFaults(`${reworded}\n\n# a closing note\n`, delivery)).toEqual([]);
  });

  it.each([
    ["the deliverer's check is dropped", (s: string) => s.replace(/^\s*"\$DIR\/terraform-deliverer-check\.sh".*\n/m, "")],
    ["the restarter's check is commented out", (s: string) => s.replace(/^(\s*)("\$DIR\/staging-restarter-check\.sh")/m, "$1# $2")],
    ["a check's failure is ignored", (s: string) => s.replace(/("\$DIR\/staging-restarter-check\.sh" "\$CTX")/, "$1 || true")],
    ["the backup taker's check is dropped (AFK-12382)", (s: string) => s.replace(/^\s*"\$DIR\/pg-backup-taker-check\.sh".*\n/m, "")],
    ["the replica tools' check is dropped (AFK-14112)", (s: string) => s.replace(/^\s*"\$DIR\/pg-replica-tools-check\.sh".*\n/m, "")],
    ["a check runs only on a namespace never named", (s: string) => s.replace('if [ -n "$hub_ns" ]; then', 'if [ -z "$hub_ns" ]; then')],
    ["the block returns before its checks", (s: string) => s.replace(/^(if checking; then\n)/m, "$1  exit 0\n")],
  ])("fails where %s", (_why, change) => {
    expect(checkFaults(change(install), delivery)).toContain(`${INSTALL}'s check mode isn't the block this guard holds`);
  });

  it("fails where the check mode goes, or moves after the script acts", () => {
    const at = install.indexOf("if checking; then");
    const end = install.indexOf("\nfi\n", at) + 4;
    const block = install.slice(at, end);
    expect(checkFaults(install.slice(0, at) + install.slice(end), delivery)).toEqual([`${INSTALL} has 0 \`if checking; then\` blocks, not one`]);
    const moved = install.slice(0, at) + install.slice(end) + "\n" + block;
    expect(checkFaults(moved, delivery)).toEqual([expect.stringMatching(/acts at "refuse_direct cert-manager" before its check mode$/)]);
  });

  it("fails where install.sh no longer declares its check mode", () => {
    expect(checkFaults(install.replace(/^declare_check$/m, "# declare_check"), delivery)).toEqual([
      `${INSTALL} no longer says it has a check mode: no top-level \`declare_check\``,
    ]);
  });

  it.each([
    ["check mode is read as another mode", (s: string) => s.replace('checking() { [ "$AFK_DELIVERY_MODE" = check ]; }', 'checking() { [ "$AFK_DELIVERY_MODE" = never ]; }')],
    ["the diff says no check mode", (s: string) => s.replace("printf '### afk-check\\n' >&3", "true")],
  ])("fails where delivery.sh's %s", (_why, change) => {
    expect(checkFaults(install, change(delivery))).toEqual([`${DELIVERY}'s checking and declare_check aren't the functions this guard holds`]);
  });

  it.each([
    ["mode read lets any mode through", (s: string) => s.replace('  *) echo "AFK_DELIVERY_MODE is diff, apply or check, not $AFK_DELIVERY_MODE" >&2; exit 2 ;;', "  *) exec 3>&1 ;;")],
    ["check mode's stdout goes nowhere", (s: string) => s.replace("  apply|check) exec 3>&1 ;;", "  apply) exec 3>&1 ;;\n  check) exec 1>/dev/null ;;")],
    ["mode is set again later", (s: string) => s.replace("applying() {", "AFK_DELIVERY_MODE=apply\napplying() {")],
  ])("fails where delivery.sh's %s", (_why, change) => {
    expect(change(delivery)).not.toBe(delivery);
    expect(checkFaults(install, change(delivery))).toEqual([`${DELIVERY}'s read of the mode isn't the one this guard holds`]);
  });
});
