import ObjectiveC
import Tauri
import UIKit
import UserNotifications

/// A notification tap or action, waiting for the web app.
struct PendingAction: Encodable {
  let id: String
  /// `open`, `reply`, `read`, `approve`, `deny` or the raw action identifier.
  let action: String
  /// What the person typed, for `reply`.
  let text: String?
  /// The notification's payload as JSON text.
  let payload: String
}

struct PushState: Encodable {
  /// `prompt`, `denied`, `granted` or `provisional`.
  let permission: String
  /// The APNs device token in hex, once this run of the app registered.
  let token: String?
  /// `sandbox` or `production`: which APNs host can reach this build.
  let environment: String
  let bundleId: String
  let deviceName: String
}

struct BadgeArgs: Decodable {
  let count: Int
}

struct CompleteArgs: Decodable {
  let id: String
}

struct Received: Encodable {
  let payload: String?
}

extension NativePlugin: UNUserNotificationCenterDelegate {
  static func action(
    _ id: String, _ title: String, _ options: UNNotificationActionOptions, _ symbol: String
  ) -> UNNotificationAction {
    if #available(iOS 15.0, *) {
      return UNNotificationAction(
        identifier: id, title: title, options: options,
        icon: UNNotificationActionIcon(systemImageName: symbol))
    }
    return UNNotificationAction(identifier: id, title: title, options: options)
  }

  static func replyAction() -> UNNotificationAction {
    if #available(iOS 15.0, *) {
      return UNTextInputNotificationAction(
        identifier: "REPLY", title: "Reply", options: [],
        icon: UNNotificationActionIcon(systemImageName: "arrowshape.turn.up.left"),
        textInputButtonTitle: "Send", textInputPlaceholder: "Message")
    }
    return UNTextInputNotificationAction(
      identifier: "REPLY", title: "Reply", options: [], textInputButtonTitle: "Send",
      textInputPlaceholder: "Message")
  }

  /// The categories the server names in `aps.category`, with their buttons.
  static func categories() -> Set<UNNotificationCategory> {
    let read = action("MARK_READ", "Mark as read", [], "envelope.open")
    let approve = action("APPROVE", "Approve", [.authenticationRequired], "checkmark")
    let deny = action("DENY", "Deny", [.authenticationRequired, .destructive], "xmark")
    return [
      UNNotificationCategory(
        identifier: "CHAT_MESSAGE", actions: [replyAction(), read], intentIdentifiers: [],
        options: []),
      UNNotificationCategory(
        identifier: "CONNECTION_REQUEST", actions: [approve, deny], intentIdentifiers: [],
        options: []),
      UNNotificationCategory(
        identifier: "GENERIC", actions: [read], intentIdentifiers: [], options: []),
    ]
  }

  static func actionName(_ identifier: String) -> String {
    switch identifier {
    case UNNotificationDefaultActionIdentifier: return "open"
    case UNNotificationDismissActionIdentifier: return "dismiss"
    case "REPLY": return "reply"
    case "MARK_READ": return "read"
    case "APPROVE": return "approve"
    case "DENY": return "deny"
    default: return identifier
    }
  }

  static func permissionName(_ status: UNAuthorizationStatus) -> String {
    switch status {
    case .notDetermined: return "prompt"
    case .denied: return "denied"
    case .provisional: return "provisional"
    default: return "granted"
    }
  }

  static func json(_ info: [AnyHashable: Any]) -> String {
    var object: [String: Any] = [:]
    for (key, value) in info {
      if let key = key as? String {
        object[key] = value
      }
    }
    guard JSONSerialization.isValidJSONObject(object),
      let data = try? JSONSerialization.data(withJSONObject: object)
    else { return "{}" }
    return String(decoding: data, as: UTF8.self)
  }

  /// Simulators and development-signed builds talk to the sandbox; App Store and TestFlight
  /// builds carry no provisioning profile and use production.
  static func apsEnvironment() -> String {
    #if targetEnvironment(simulator)
      return "sandbox"
    #else
      guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
        let data = try? Data(contentsOf: url),
        let text = String(data: data, encoding: .isoLatin1),
        let start = text.range(of: "<?xml"),
        let end = text.range(of: "</plist>"),
        let xml = String(text[start.lowerBound..<end.upperBound]).data(using: .isoLatin1),
        let plist = try? PropertyListSerialization.propertyList(from: xml, format: nil)
          as? [String: Any],
        let entitlements = plist["Entitlements"] as? [String: Any],
        let aps = entitlements["aps-environment"] as? String
      else { return "production" }
      return aps == "development" ? "sandbox" : "production"
    #endif
  }

  static func setBadge(_ count: Int) {
    if #available(iOS 16.0, *) {
      UNUserNotificationCenter.current().setBadgeCount(count) { _ in }
    } else {
      UIApplication.shared.applicationIconBadgeNumber = count
    }
  }

  func currentState(_ done: @escaping (PushState) -> Void) {
    UNUserNotificationCenter.current().getNotificationSettings { settings in
      let permission = NativePlugin.permissionName(settings.authorizationStatus)
      DispatchQueue.main.async {
        done(
          PushState(
            permission: permission, token: self.token,
            environment: NativePlugin.apsEnvironment(),
            bundleId: Bundle.main.bundleIdentifier ?? "", deviceName: UIDevice.current.name))
      }
    }
  }

  // MARK: commands

  @objc func pushState(_ invoke: Invoke) {
    currentState { invoke.resolve($0) }
  }

  /// Asks for permission (the system shows its prompt once), then registers with APNs and answers
  /// with the token. A refusal answers with `permission: denied` and no token.
  @objc func pushRegister(_ invoke: Invoke) {
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) {
      granted, error in
      if let error = error {
        invoke.reject(error.localizedDescription, code: "permission_failed")
        return
      }
      DispatchQueue.main.async {
        guard granted else {
          self.currentState { invoke.resolve($0) }
          return
        }
        self.installTokenHooks()
        self.tokenWaiters.append(invoke)
        UIApplication.shared.registerForRemoteNotifications()
        DispatchQueue.main.asyncAfter(deadline: .now() + 30) {
          if let index = self.tokenWaiters.firstIndex(where: { $0 === invoke }) {
            self.tokenWaiters.remove(at: index)
            invoke.reject("No push token arrived in time.", code: "registration_timeout")
          }
        }
      }
    }
  }

  /// Forgets the token and clears the badge and the delivered notifications (on sign-out).
  @objc func pushReset(_ invoke: Invoke) {
    DispatchQueue.main.async {
      self.token = nil
      NativePlugin.setBadge(0)
      UNUserNotificationCenter.current().removeAllDeliveredNotifications()
      invoke.resolve()
    }
  }

  /// At zero unread, the delivered notifications are stale, so they go with the badge.
  @objc func pushSetBadge(_ invoke: Invoke) {
    guard let args = try? invoke.parseArgs(BadgeArgs.self) else {
      invoke.reject("count is required")
      return
    }
    DispatchQueue.main.async {
      NativePlugin.setBadge(max(0, args.count))
      if args.count <= 0 {
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
      }
      invoke.resolve()
    }
  }

  @objc func pushTakePending(_ invoke: Invoke) {
    DispatchQueue.main.async {
      let taken = self.pending
      self.pending = []
      invoke.resolve(taken)
    }
  }

  /// The web app finished an action: the system may suspend the app again.
  @objc func pushComplete(_ invoke: Invoke) {
    guard let args = try? invoke.parseArgs(CompleteArgs.self) else {
      invoke.reject("id is required")
      return
    }
    DispatchQueue.main.async {
      self.finish(args.id)
      invoke.resolve()
    }
  }

  func finish(_ id: String) {
    if let finish = finishers.removeValue(forKey: id) {
      finish()
    }
  }

  // MARK: device token

  /// The app delegate comes from the windowing library.
  /// So the two token callbacks are added to its class here.
  /// UIKit caches which callbacks a delegate has, so the delegate is set again afterwards.
  func installTokenHooks() {
    guard !hooksInstalled, let delegate = UIApplication.shared.delegate,
      let delegateClass = object_getClass(delegate)
    else { return }
    let registered: @convention(block) (AnyObject, UIApplication, NSData) -> Void = {
      _, _, data in
      NativePlugin.shared?.didRegister(data as Data)
    }
    let failed: @convention(block) (AnyObject, UIApplication, NSError) -> Void = { _, _, error in
      NativePlugin.shared?.didFail(error)
    }
    class_addMethod(
      delegateClass,
      #selector(
        UIApplicationDelegate.application(_:didRegisterForRemoteNotificationsWithDeviceToken:)),
      imp_implementationWithBlock(registered), "v@:@@")
    class_addMethod(
      delegateClass,
      #selector(
        UIApplicationDelegate.application(_:didFailToRegisterForRemoteNotificationsWithError:)),
      imp_implementationWithBlock(failed), "v@:@@")
    appDelegate = delegate
    UIApplication.shared.delegate = nil
    UIApplication.shared.delegate = delegate
    hooksInstalled = true
  }

  func didRegister(_ data: Data) {
    let hex = data.map { String(format: "%02x", $0) }.joined()
    DispatchQueue.main.async {
      self.token = hex
      let waiters = self.tokenWaiters
      self.tokenWaiters = []
      self.currentState { state in
        for waiter in waiters {
          waiter.resolve(state)
        }
        _ = try? self.trigger("token", data: state)
      }
    }
  }

  func didFail(_ error: NSError) {
    DispatchQueue.main.async {
      let waiters = self.tokenWaiters
      self.tokenWaiters = []
      for waiter in waiters {
        waiter.reject(error.localizedDescription, code: "registration_failed")
      }
    }
  }

  // MARK: delivery

  /// A notification that arrives while the app is open still shows as a banner.
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    if #available(iOS 14.0, *) {
      completionHandler([.banner, .list, .sound, .badge])
    } else {
      completionHandler([.alert, .sound, .badge])
    }
    let payload = NativePlugin.json(notification.request.content.userInfo)
    DispatchQueue.main.async {
      _ = try? self.trigger("received", data: Received(payload: payload))
    }
  }

  /// A tap or an action button: queued for the web app, which signs the request with the session.
  /// The app keeps running in the background until it finishes, at most 25 seconds.
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let action = NativePlugin.actionName(response.actionIdentifier)
    let text = (response as? UNTextInputNotificationResponse)?.userText
    let payload = NativePlugin.json(response.notification.request.content.userInfo)
    DispatchQueue.main.async {
      let id = UUID().uuidString
      let app = UIApplication.shared
      var task = UIBackgroundTaskIdentifier.invalid
      var done = false
      let finish = {
        if done { return }
        done = true
        completionHandler()
        if task != .invalid {
          app.endBackgroundTask(task)
          task = .invalid
        }
      }
      task = app.beginBackgroundTask(withName: "notification action") { finish() }
      self.finishers[id] = finish
      self.pending.append(PendingAction(id: id, action: action, text: text, payload: payload))
      DispatchQueue.main.asyncAfter(deadline: .now() + 25) { self.finish(id) }
      _ = try? self.trigger("action", data: Received(payload: nil))
    }
  }
}
