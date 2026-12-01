/*
 * The runner's seal (AFK-9773, AFK-9772's record): a Node-API addon whose
 * loading makes the process non-dumpable (PR_SET_DUMPABLE 0), so its
 * /proc/<pid>/environ and mem are root's and no process lacking
 * CAP_SYS_PTRACE can trace it, whatever the node's ptrace scope. A pod's
 * runner, which holds the session's gateway token for its forwarder, loads it
 * before anything else and doesn't start where `sealed` reads false
 * (runner/runner.mts). execve clears the mark, so what the runner starts is
 * ordinary. Built in the runner image beside node-pty's pty.node.
 */
#include <node_api.h>
#include <sys/prctl.h>

static napi_value Init(napi_env env, napi_value exports) {
  napi_value sealed;
  int ok = prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) == 0 && prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) == 0;
  napi_get_boolean(env, ok, &sealed);
  napi_set_named_property(env, exports, "sealed", sealed);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
