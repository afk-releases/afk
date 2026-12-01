<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite: a precondition worth knowing about" (69316424-f304-4794-865a-cf816e046a87); change it there. -->

# The plugin eval suite: a precondition worth knowing about

## A precondition worth knowing about

**On the M5, nothing needed moving before a run.** AFK-635 took the links out of `~/.docker` for good (below). What held there was **one eval at a time**, because each run started a sandbox in Colima's VM, whose memory the board's afk-pg shared, so a Do agreed the order with any other running `claude plugin eval` (the ops manager, 19 Oct 2026). Since the switch to the hub, an eval runs in a pod in a cell (`run_eval`, *Running it*). The Docker Desktop instructions below are for any other Mac.

`claude plugin eval` refuses any Bash-granting run when the Docker credential store holds a symbolic link anywhere in its tree, wherever that link points. `DOCKER_CONFIG` is not an escape — the check covers `~/.docker` regardless — and only the `cli-plugins` links are exempt.

On macOS with Docker Desktop, two sites hold links and **both** have to be moved, or the run fails at once with the same message:

- `~/.docker/bin/lib` — sixteen sibling-relative dylib links, Model Runner's.
- `~/.docker/modules/scout/backup/cli-plugins/docker-scout` — one link, Scout's backup pointer. The live plugin at `~/.docker/cli-plugins/` is exempt and untouched.

**Aside means outside `~/.docker`.** The check walks the whole tree, so `mv ~/.docker/bin/lib ~/.docker/bin/lib.aside` clears nothing — a wasted run to learn (AFK-247). Move both into a scratch directory, run, then move both back in a step of its own, since a platform restart kills anything chained behind the run. Verify with `find ~/.docker -type l | grep -v "^$HOME/.docker/cli-plugins/"`, which should print nothing while the run is in flight and all seventeen links once it is over. The obvious shorter form, `grep -v /cli-plugins/`, is wrong and was in this document until AFK-302: Scout's backup path *contains* `/cli-plugins/`, so that filter hides the second site and prints nothing whether or not it has been moved. What breaks meanwhile: `docker model`, and nothing else.

**On the M5 (since 9 Oct 2026).** Docker Desktop is gone, replaced by Colima, and its leftovers were the links: `~/.docker/bin` (six, all dangling into the removed Docker.app) and `~/.docker/cli-plugins.docker-desktop.bak` (fifteen, kept by AFK-663). On the user's say-so, AFK-635 moved both out of `~/.docker` for good, so `find ~/.docker -type l | grep -v "^$HOME/.docker/cli-plugins/"` prints nothing now. **The second precondition is a named Claude token.** A session's Bash holds none of afk's account tokens (AFK-859), and a bare `claude` there would fall back to the Mac's own claude.ai login in the Keychain: a person's own sign-in, outside every pool and meter. So the wrapper runs only on `--claude-token NAME` (see *Which account a run draws on*, under Running it) and refuses without one. The ops manager's 19 Oct 2026 judgement that pilots may run on that login (AFK-199) was withdrawn by AFK-3195; whether the Mac is logged in no longer matters to a run.
