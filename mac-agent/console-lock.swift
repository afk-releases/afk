// afk's Mac service (AFK-1821): locks the console's screen the moment
// `afk-console` is logged in to it. scripts/setup-mac-host.sh compiles it to
// /opt/afk/console-lock, root's. At every boot the LaunchDaemon
// com.laurence79.afk.console-lock waits for afk-console at the console and
// runs it as afk-console, in its own domain (`launchctl asuser`), since
// Background Task Management refuses an unapproved LaunchAgent. Nobody knows
// afk-console's password, so nobody unlocks the screen: the session is there
// only so that the GUI exists for WebDriverAgent and Virtualization.framework.
import Darwin

guard let me = getpwuid(getuid()), String(cString: me.pointee.pw_name) == "afk-console" else {
  fputs("console-lock: runs only as afk-console\n", stderr)
  exit(2)
}
let login = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_NOW)
guard let login, let symbol = dlsym(login, "SACLockScreenImmediate") else {
  fputs("console-lock: login.framework has no SACLockScreenImmediate\n", stderr)
  exit(1)
}
typealias LockScreen = @convention(c) () -> Int32
exit(unsafeBitCast(symbol, to: LockScreen.self)())
