import Foundation
import LocalAuthentication
import Darwin
let context = LAContext()
guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { exit(1) }
context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "访问 TernTTY 备份与恢复") { ok, _ in
    exit(ok ? 0 : 1)
}
dispatchMain()
