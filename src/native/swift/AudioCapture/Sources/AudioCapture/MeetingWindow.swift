import AppKit
import CoreAudio

// Query I/O state only. The browser can continue a call in a background tab.
@available(macOS 14.2, *)
private func audioState(of bundle: String) -> String {
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    let system = AudioObjectID(kAudioObjectSystemObject)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return "unknown" }
    var clients = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &clients) == noErr else { return "unknown" }
    var hasOutput = false
    for client in clients {
        address.mSelector = kAudioProcessPropertyBundleID
        var owner: Unmanaged<CFString>?
        size = UInt32(MemoryLayout.size(ofValue: owner))
        guard AudioObjectGetPropertyData(client, &address, 0, nil, &size, &owner) == noErr,
              let owner else { continue }
        let name = owner.takeRetainedValue() as String
        guard name == bundle || name.hasPrefix(bundle + ".") else { continue }
        // Remember a microphone in use as the baseline. Playback alone might be a video.
        for (selector, state) in [(kAudioProcessPropertyIsRunningInput, "input"), (kAudioProcessPropertyIsRunningOutput, "output")] {
            address.mSelector = selector
            var running: UInt32 = 0
            size = UInt32(MemoryLayout.size(ofValue: running))
            guard AudioObjectGetPropertyData(client, &address, 0, nil, &size, &running) == noErr else { return "unknown" }
            if running != 0 {
                if state == "input" { return "input" }
                hasOutput = true
            }
        }
    }
    return hasOutput ? "output" : "idle"
}

func meetingWindowState(_ id: CGWindowID, previousOwner: pid_t) -> String {
    // The WindowServer can omit a hidden call or retain a closed window.
    guard let windows = CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]], !windows.isEmpty else { return "0 unknown" }
    let window = windows.first { $0[kCGWindowNumber as String] as? CGWindowID == id }
    let pid = window?[kCGWindowOwnerPID as String] as? pid_t ?? previousOwner
    guard pid > 0 else { return "0 unknown" }
    guard let owner = NSRunningApplication(processIdentifier: pid), !owner.isTerminated else { return "\(pid) closed" }
    guard #available(macOS 14.2, *), let bundle = owner.bundleIdentifier else { return "\(pid) unknown" }
    return "\(pid) \(audioState(of: bundle))"
}
