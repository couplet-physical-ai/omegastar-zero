import SwiftRs
import Tauri
import UIKit
import UserNotifications
import WebKit

/// The app's phone features. Push.swift does push notifications.
/// Secrets.swift keeps a keychain secret behind Face ID or the passcode.
/// Haptics.swift plays the Taptic Engine.
class NativePlugin: Plugin {
  static weak var shared: NativePlugin?

  /// Notification taps and actions the web app has not taken yet.
  var pending: [PendingAction] = []
  /// Finishes the system's handling of one pending action, keyed by its id.
  var finishers: [String: () -> Void] = [:]
  /// `push_register` calls waiting for the device token.
  var tokenWaiters: [Invoke] = []
  var token: String?
  var hooksInstalled = false
  /// The app delegate, held while its class gets the token callbacks (see Push.swift).
  var appDelegate: UIApplicationDelegate?

  override init() {
    super.init()
    NativePlugin.shared = self
    let center = UNUserNotificationCenter.current()
    center.delegate = self
    center.setNotificationCategories(NativePlugin.categories())
  }

  override func load(webview: WKWebView) {
    let center = UNUserNotificationCenter.current()
    if center.delegate !== self {
      center.delegate = self
    }
  }
}

@_cdecl("init_plugin_native")
func initPlugin() -> Plugin {
  return NativePlugin()
}
