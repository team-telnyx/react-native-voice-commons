import Foundation
import NitroModules

final class HybridTelnyxCallReportV2: HybridTelnyxCallReportV2Spec {
    var hybridContext = margelo.nitro.HybridContext()
    var memorySize: Int { getSizeOf(self) }
    private let bridge = NativeCallReportV2()
    func execute(inputJson: String) -> Promise<String> {
        // Nitro0.16 cannot propagate synchronous Swift errors through its generated
        // C++ thunk. Malformed JSON/admission failures must reject, never abort.
        do {
            let operation = try bridge.operation(inputJson: inputJson)
            return Promise.async { try await operation() }
        } catch {
            return Promise.rejected(withError: error)
        }
    }
}
