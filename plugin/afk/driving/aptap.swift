// aptap: record the audio of every process under some root pids, through a
// Core Audio process tap (macOS 14.2+). New audio processes under the roots
// (Chrome starts its audio helper only when a page first plays) are added to
// the tap as they appear, polled every 200 ms. AFK-517 found this, not
// ScreenCaptureKit, is what hears a Playwright Chrome: Chrome plays from a
// helper process, and SCK's per-app filter recorded silence.
//
// usage: aptap <out.wav> <root pid> [<root pid> ...]
// Prints `first_sample_epoch_ms=<n>` at the first buffer (the first sound
// the roots make; none, and the file stays empty) and the pids it taps;
// stops cleanly on SIGINT/SIGTERM, printing `stopped`.
//
// Built on first use by aptap.mjs, which is what a rehearsal runs.
import AVFoundation
import CoreAudio
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
let args = CommandLine.arguments
guard args.count >= 3 else { print("usage: aptap <out.wav> <root pid>..."); exit(1) }
let outURL = URL(fileURLWithPath: args[1])
let roots = Set(args.dropFirst(2).compactMap { pid_t($0) })

func fail(_ s: String, _ st: OSStatus = 0, code: Int32 = 1) -> Never {
  FileHandle.standardError.write("aptap: \(s) (\(st))\n".data(using: .utf8)!); exit(code)
}
func addr(_ sel: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}
func parent(_ pid: pid_t) -> pid_t {
  var info = proc_bsdinfo()
  let n = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout<proc_bsdinfo>.size))
  return n > 0 ? pid_t(info.pbi_ppid) : 0
}
func underRoots(_ pid: pid_t) -> Bool {
  var p = pid
  for _ in 0..<16 { if roots.contains(p) { return true }; p = parent(p); if p <= 1 { return false } }
  return false
}
/// Core Audio process objects whose pid is under a root.
func audioProcesses() -> [AudioObjectID: pid_t] {
  var a = addr(kAudioHardwarePropertyProcessObjectList)
  var size: UInt32 = 0
  AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size)
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / 4)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &ids)
  var out: [AudioObjectID: pid_t] = [:]
  for id in ids {
    var pa = addr(kAudioProcessPropertyPID); var pid: pid_t = 0; var ps = UInt32(4)
    AudioObjectGetPropertyData(id, &pa, 0, nil, &ps, &pid)
    if underRoots(pid) { out[id] = pid }
  }
  return out
}
func defaultOutputUID() -> String {
  var a = addr(kAudioHardwarePropertyDefaultSystemOutputDevice)
  var dev = AudioObjectID(0); var s = UInt32(4)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &s, &dev)
  var ua = addr(kAudioDevicePropertyDeviceUID); var uid: CFString = "" as CFString; var us = UInt32(MemoryLayout<CFString>.size)
  AudioObjectGetPropertyData(dev, &ua, 0, nil, &us, &uid)
  return uid as String
}

// Without System Audio Recording for the responsible process (afk's
// LaunchAgent node), creating the tap's aggregate device hangs with no
// prompt and no error. Nothing else here can block, so a watchdog armed now
// and disarmed once the device exists turns that hang into a named failure.
let ready = DispatchSemaphore(value: 0)
DispatchQueue.global().async {
  if ready.wait(timeout: .now() + 5) == .timedOut {
    fail("the audio tap did not start within 5 s: the process afk runs under (its LaunchAgent's node) needs System Audio Recording Only, in System Settings › Privacy & Security › Screen & System Audio Recording", code: 3)
  }
}

var tapped = audioProcesses()
let desc = CATapDescription(stereoMixdownOfProcesses: Array(tapped.keys))
desc.uuid = UUID()
desc.muteBehavior = .unmuted
desc.isPrivate = true
var tapID = AudioObjectID(0)
var st = AudioHardwareCreateProcessTap(desc, &tapID)
if st != noErr { fail("AudioHardwareCreateProcessTap failed", st) }
print("tapping pids \(tapped.values.sorted())")

var fa = addr(kAudioTapPropertyFormat)
var asbd = AudioStreamBasicDescription(); var fs = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
st = AudioObjectGetPropertyData(tapID, &fa, 0, nil, &fs, &asbd)
if st != noErr { fail("tap format", st) }
guard let format = AVAudioFormat(streamDescription: &asbd) else { fail("format") }

let outUID = defaultOutputUID()
let aggDesc: [String: Any] = [
  kAudioAggregateDeviceNameKey: "aptap",
  kAudioAggregateDeviceUIDKey: UUID().uuidString,
  kAudioAggregateDeviceMainSubDeviceKey: outUID,
  kAudioAggregateDeviceIsPrivateKey: true,
  kAudioAggregateDeviceIsStackedKey: false,
  kAudioAggregateDeviceTapAutoStartKey: true,
  kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outUID]],
  kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: desc.uuid.uuidString]],
]
var aggID = AudioObjectID(0)
st = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &aggID)
ready.signal()
if st != noErr { fail("aggregate device", st) }

let file: AVAudioFile
do {
  file = try AVAudioFile(forWriting: outURL, settings: format.settings,
                         commonFormat: .pcmFormatFloat32, interleaved: format.isInterleaved)
} catch { fail("cannot write \(outURL.path): \(error)") }
var first = true
var tb = mach_timebase_info(); mach_timebase_info(&tb)
var procID: AudioDeviceIOProcID?
st = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, nil) { _, inData, inTime, _, _ in
  if first {
    first = false
    let hostNs = Double(inTime.pointee.mHostTime) * Double(tb.numer) / Double(tb.denom)
    let nowNs = Double(mach_absolute_time()) * Double(tb.numer) / Double(tb.denom)
    let epochMs = Date().timeIntervalSince1970 * 1000 - (nowNs - hostNs) / 1e6
    print(String(format: "first_sample_epoch_ms=%.0f", epochMs))
  }
  guard let buf = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: inData, deallocator: nil) else { return }
  try? file.write(from: buf)
}
if st != noErr { fail("ioproc", st) }
st = AudioDeviceStart(aggID, procID)
if st != noErr { fail("start", st) }
print("recording")

// Follow the tree: add audio processes that appear later.
let poll = DispatchSource.makeTimerSource(queue: .main)
poll.schedule(deadline: .now() + 0.2, repeating: 0.2)
poll.setEventHandler {
  let now = audioProcesses()
  if Set(now.keys) != Set(tapped.keys) {
    tapped = now
    desc.processes = Array(now.keys)
    var da = addr(kAudioTapPropertyDescription)
    var d: CATapDescription = desc
    let s = AudioObjectSetPropertyData(tapID, &da, 0, nil, UInt32(MemoryLayout<CATapDescription>.size), &d)
    print("tapping pids \(now.values.sorted()) (\(s))")
  }
}
poll.resume()

var sources: [DispatchSourceSignal] = []
for sig in [SIGINT, SIGTERM] {
  signal(sig, SIG_IGN)
  let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
  src.setEventHandler {
    AudioDeviceStop(aggID, procID)
    AudioDeviceDestroyIOProcID(aggID, procID!)
    AudioHardwareDestroyAggregateDevice(aggID)
    AudioHardwareDestroyProcessTap(tapID)
    print("stopped")
    exit(0)
  }
  src.resume(); sources.append(src)
}
dispatchMain()
