// First, so a module's own `promisify(execFile)` is of the counted one; then the home, before anything reads it.
import "../outside-count";
import "./home";
import { actionBudgets } from "./harness";
import { ROLE_ACTIONS, setupRoles } from "./roles";

actionBudgets("roles", ROLE_ACTIONS, setupRoles);
