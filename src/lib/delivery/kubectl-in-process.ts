/**
 * Python that runs a test's kubectl stand-in inside the script under test
 * rather than as a process of its own (AFK-10149): it puts a `subprocess.run`
 * in place that, for a `kubectl` call, runs the stand-in file at
 * `$STAND_IN/kubectl` with the call as its `sys.argv`, and hands back what a
 * process would: its exit code, what it printed and what it wrote to stderr,
 * raising `CalledProcessError` under `check=True`. Any other command runs as
 * ever. A grow's 15-minute wait polls the stand-in 180 times, each a Python
 * started afresh where it sits on PATH, so the cases that only walk the
 * waits run it this way, and one case per file keeps it on PATH.
 */
export const KUBECTL_IN_PROCESS = String.raw`
import contextlib as _contextlib, io as _io, os as _os, subprocess as _subprocess, sys as _sys
_real_run = _subprocess.run
_stand_in = compile(open(_os.path.join(_os.environ["STAND_IN"], "kubectl")).read(), "kubectl", "exec")
def _kubectl_run(cmd, *args, check=False, capture_output=False, text=False, stdout=None, stderr=None, **kw):
    if not cmd or cmd[0] != "kubectl":
        return _real_run(cmd, *args, check=check, capture_output=capture_output, text=text, stdout=stdout, stderr=stderr, **kw)
    out, err, argv, code = _io.StringIO(), _io.StringIO(), _sys.argv, 0
    _sys.argv = list(cmd)
    try:
        with _contextlib.redirect_stdout(out), _contextlib.redirect_stderr(err):
            exec(_stand_in, {"__name__": "__main__"})
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    finally:
        _sys.argv = argv
    def kept(said, to, real):
        if capture_output or to == _subprocess.PIPE:
            return said if text else said.encode()
        if to is None:
            real.write(said)
        return None
    done = _subprocess.CompletedProcess(cmd, code, kept(out.getvalue(), stdout, _sys.stdout), kept(err.getvalue(), stderr, _sys.stderr))
    if check and code:
        raise _subprocess.CalledProcessError(code, cmd, done.stdout, done.stderr)
    return done
_subprocess.run = _kubectl_run
`;
