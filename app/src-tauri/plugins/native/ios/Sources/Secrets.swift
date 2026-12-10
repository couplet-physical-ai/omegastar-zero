import LocalAuthentication
import Security
import Tauri
import UIKit

struct SecretArgs: Decodable {
  let account: String
  let secret: String
}

struct AccountArgs: Decodable {
  let account: String
  let reason: String?
}

struct BiometricState: Encodable {
  /// Whether Face ID, Touch ID or the passcode can guard a secret on this device.
  let available: Bool
  /// `faceID`, `touchID`, `opticID` or `none` (passcode only).
  let kind: String
}

struct StoredSecret: Encodable {
  let stored: Bool
}

struct SecretValue: Encodable {
  let secret: String
}

/// One secret per account in the keychain, readable only after Face ID, Touch ID or the passcode,
/// and only on this device.
extension NativePlugin {
  static let secretService = "omegastarzero.secret"

  static func secretQuery(_ account: String) -> [String: Any] {
    return [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: secretService,
      kSecAttrAccount as String: account,
    ]
  }

  static func biometryName(_ type: LABiometryType) -> String {
    switch type {
    case .faceID: return "faceID"
    case .touchID: return "touchID"
    case .none: return "none"
    default: return "opticID"
    }
  }

  static func keychainMessage(_ status: OSStatus) -> String {
    return (SecCopyErrorMessageString(status, nil) as String?) ?? "Keychain error \(status)."
  }

  @objc func biometricState(_ invoke: Invoke) {
    let context = LAContext()
    var error: NSError?
    let available = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error)
    invoke.resolve(
      BiometricState(available: available, kind: NativePlugin.biometryName(context.biometryType)))
  }

  @objc func secretStore(_ invoke: Invoke) {
    guard let args = try? invoke.parseArgs(SecretArgs.self) else {
      invoke.reject("account and secret are required")
      return
    }
    guard
      let access = SecAccessControlCreateWithFlags(
        nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .userPresence, nil)
    else {
      invoke.reject("The keychain refused the access rule.", code: "failed")
      return
    }
    SecItemDelete(NativePlugin.secretQuery(args.account) as CFDictionary)
    var item = NativePlugin.secretQuery(args.account)
    item[kSecValueData as String] = Data(args.secret.utf8)
    item[kSecAttrAccessControl as String] = access
    let status = SecItemAdd(item as CFDictionary, nil)
    if status == errSecSuccess {
      invoke.resolve()
    } else {
      invoke.reject(NativePlugin.keychainMessage(status), code: "failed")
    }
  }

  /// Whether a secret is stored, without asking for Face ID.
  @objc func secretHas(_ invoke: Invoke) {
    guard let args = try? invoke.parseArgs(AccountArgs.self) else {
      invoke.reject("account is required")
      return
    }
    let context = LAContext()
    context.interactionNotAllowed = true
    var query = NativePlugin.secretQuery(args.account)
    query[kSecUseAuthenticationContext as String] = context
    let status = SecItemCopyMatching(query as CFDictionary, nil)
    invoke.resolve(
      StoredSecret(stored: status == errSecSuccess || status == errSecInteractionNotAllowed))
  }

  /// Shows the Face ID (or passcode) prompt, then answers with the secret.
  /// The prompt comes from evaluating the policy first.
  /// The keychain read reuses the authenticated context, so the person is asked once.
  /// The item's own `.userPresence` rule still guards it against any read without this context.
  @objc func secretRead(_ invoke: Invoke) {
    guard let args = try? invoke.parseArgs(AccountArgs.self) else {
      invoke.reject("account is required")
      return
    }
    let context = LAContext()
    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: args.reason ?? "Unlock") {
      ok, error in
      guard ok else {
        let code = (error as? LAError)?.code
        switch code {
        case .userCancel?, .appCancel?, .systemCancel?, .userFallback?:
          invoke.reject("Cancelled.", code: "cancelled")
        case .authenticationFailed?:
          invoke.reject("Face ID or the passcode did not match.", code: "auth_failed")
        default:
          invoke.reject(error?.localizedDescription ?? "Face ID is not available.", code: "failed")
        }
        return
      }
      NativePlugin.readSecret(args.account, context: context, invoke: invoke)
    }
  }

  static func readSecret(_ account: String, context: LAContext, invoke: Invoke) {
    var query = secretQuery(account)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    query[kSecUseAuthenticationContext as String] = context
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    switch status {
    case errSecSuccess:
      if let data = result as? Data, let secret = String(data: data, encoding: .utf8) {
        invoke.resolve(SecretValue(secret: secret))
      } else {
        invoke.reject("The stored secret is unreadable.", code: "failed")
      }
    case errSecUserCanceled:
      invoke.reject("Cancelled.", code: "cancelled")
    case errSecItemNotFound:
      invoke.reject("Nothing is stored.", code: "not_found")
    case errSecAuthFailed:
      invoke.reject("Face ID or the passcode did not match.", code: "auth_failed")
    default:
      invoke.reject(keychainMessage(status), code: "failed")
    }
  }

  @objc func secretDelete(_ invoke: Invoke) {
    guard let args = try? invoke.parseArgs(AccountArgs.self) else {
      invoke.reject("account is required")
      return
    }
    let status = SecItemDelete(NativePlugin.secretQuery(args.account) as CFDictionary)
    if status == errSecSuccess || status == errSecItemNotFound {
      invoke.resolve()
    } else {
      invoke.reject(NativePlugin.keychainMessage(status), code: "failed")
    }
  }
}
