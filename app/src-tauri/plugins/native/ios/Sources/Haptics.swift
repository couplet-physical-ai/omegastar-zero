import Tauri
import UIKit

struct HapticArgs: Decodable {
  let kind: String
}

extension NativePlugin {
  /// `success`, `warning`, `error`, `selection`, `medium`, or a light tap for anything else.
  @objc func haptic(_ invoke: Invoke) {
    let kind = (try? invoke.parseArgs(HapticArgs.self))?.kind ?? "light"
    DispatchQueue.main.async {
      switch kind {
      case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
      case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
      case "error": UINotificationFeedbackGenerator().notificationOccurred(.error)
      case "selection": UISelectionFeedbackGenerator().selectionChanged()
      case "medium": UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
      }
      invoke.resolve()
    }
  }
}
