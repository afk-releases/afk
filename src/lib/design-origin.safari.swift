// Loads one URL in a WKWebView, which is Safari's own engine (the system
// WebKit), for design-origin.safari.test.ts (AFK-971). No window is shown:
// the app never activates and the view is in none. It quits after the
// seconds it is given; the page reports what it saw to the test's server.
//
//   swiftc -O design-origin.safari.swift -o safari-load && ./safari-load <url> <seconds>
import AppKit
import WebKit

let args = CommandLine.arguments
guard args.count == 3, let url = URL(string: args[1]), let seconds = Double(args[2]) else {
  FileHandle.standardError.write("usage: safari-load <url> <seconds>\n".data(using: .utf8)!)
  exit(2)
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: config)
view.load(URLRequest(url: url))
DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { exit(0) }
app.run()
