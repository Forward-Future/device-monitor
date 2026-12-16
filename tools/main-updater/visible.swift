import AppKit

let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.devicemonitor.app")
guard !apps.isEmpty,
      let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, 0) as? [[String: Any]],
      !windows.isEmpty else { exit(2) }
let ids = Set(apps.map { $0.processIdentifier })
let visible = windows.contains {
    ids.contains($0["kCGWindowOwnerPID"] as? Int32 ?? -1) && ($0["kCGWindowLayer"] as? Int) == 0
}
print(visible ? "visible" : "hidden")
