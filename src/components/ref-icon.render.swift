// For ref-icon.render.test.ts (AFK-2534): where a ref's icon and its text
// are painted, read from pixels, since a browser rounds both when it paints
// and its layout's rects never show that.
//
//   ref-icon-render snap <url> <width> <dpr> <png out>
//     Loads the page in a WKWebView, the system WebKit Safari runs on, at that
//     CSS width and device pixel ratio, with no window shown. Once the page
//     sets `window.rects`, writes its snapshot and prints the rects.
//   ref-icon-render ink <png> <dpr> <rects json>
//     For each row's icon box (painted #f0f) and its ref's letters (painted
//     #fff on black), the top and bottom of what was painted, edge rows
//     weighted by their coverage, in CSS px; prints the icon's centre less
//     the capitals' middle, one number a row.
import AppKit
import WebKit

let a = CommandLine.arguments
func fail(_ s: String) -> Never { FileHandle.standardError.write((s + "\n").data(using: .utf8)!); exit(2) }

/// The image as RGBA bytes, with the context that owns them, which must
/// outlive every read of them.
func pixels(_ cg: CGImage) -> (CGContext, UnsafeMutablePointer<UInt8>, Int, Int) {
  let w = cg.width, h = cg.height
  let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
  return (ctx, ctx.data!.assumingMemoryBound(to: UInt8.self), w, h)
}

/// The painted top and bottom inside a rect (CSS px), by a pixel's coverage.
func extent(_ px: UnsafeMutablePointer<UInt8>, _ w: Int, _ h: Int, _ dpr: Double, _ r: [Double], _ cover: (Double, Double, Double) -> Double) -> (Double, Double)? {
  let x0 = max(0, Int((r[0] * dpr).rounded(.down)) + 1), x1 = min(w - 1, Int((r[2] * dpr).rounded(.up)) - 1)
  let y0 = max(0, Int((r[1] * dpr).rounded(.down)) - 3), y1 = min(h - 1, Int((r[3] * dpr).rounded(.up)) + 3)
  guard x1 > x0, y1 > y0 else { return nil }
  var rows: [Double] = []
  for y in y0...y1 {
    var most = 0.0
    for x in x0...x1 {
      let p = px + (y * w + x) * 4
      most = max(most, cover(Double(p[0]) / 255, Double(p[1]) / 255, Double(p[2]) / 255))
    }
    rows.append(min(1, most))
  }
  guard let f = rows.firstIndex(where: { $0 > 0.04 }), let l = rows.lastIndex(where: { $0 > 0.04 }) else { return nil }
  return ((Double(y0 + f) + 1 - rows[f]) / dpr, (Double(y0 + l) + rows[l]) / dpr)
}

if a.count == 5 && a[1] == "ink" {
  guard let img = NSImage(contentsOfFile: a[2]), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { fail("ink: no image at \(a[2])") }
  guard let dpr = Double(a[3]), let data = FileManager.default.contents(atPath: a[4]),
        let rects = (try? JSONSerialization.jsonObject(with: data)) as? [[String: [Double]]] else { fail("ink: no rects in \(a[4])") }
  let (ctx, px, w, h) = pixels(cg)
  var out: [Double?] = []
  for r in rects {
    let icon = extent(px, w, h, dpr, r["icon"]!) { red, green, blue in max(0, min(red, blue) - green) }
    let caps = extent(px, w, h, dpr, r["caps"]!) { red, green, blue in min(red, green, blue) }
    if let icon, let caps { out.append(((icon.0 + icon.1) - (caps.0 + caps.1)) / 2) } else { out.append(nil) }
  }
  print(String(data: try! JSONSerialization.data(withJSONObject: out.map { $0 as Any? ?? NSNull() }), encoding: .utf8)!)
  withExtendedLifetime(ctx) {}
  exit(0)
}

guard a.count == 6, a[1] == "snap", let url = URL(string: a[2]), let width = Double(a[3]), let dpr = Double(a[4]) else {
  fail("usage: ref-icon-render snap <url> <width> <dpr> <png> | ink <png> <dpr> <rects json>")
}
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: 1200), configuration: config)
// WebKit's own override of the screen's ratio (WKWebView's private
// `_setOverrideDeviceScaleFactor:`), so one Mac can draw at 1, 2 and 3.
view.setValue(CGFloat(dpr), forKey: "overrideDeviceScaleFactor")
let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: width, height: 1200), styleMask: [.borderless], backing: .buffered, defer: false)
window.contentView = view
view.load(URLRequest(url: url))

func poll() {
  view.evaluateJavaScript("window.rects ? JSON.stringify(window.rects) : ''") { v, _ in
    guard let s = v as? String, !s.isEmpty else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.2, execute: poll); return }
    let cfg = WKSnapshotConfiguration()
    cfg.afterScreenUpdates = true
    view.takeSnapshot(with: cfg) { img, err in
      guard let img, let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { fail("snapshot: \(String(describing: err))") }
      let rep = NSBitmapImageRep(cgImage: cg)
      try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: a[5]))
      print(s)
      exit(0)
    }
  }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 0.2, execute: poll)
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { fail("the page never set window.rects") }
app.run()
