# iPhone app

The iPhone app is the same app as the desktop and web app, built for iOS. It adds push notifications with inline Reply, Mark as read, Approve and Deny, and a badge with your unread count. Face ID unlocks Passwords, and the app has haptics, pull to refresh and `omegastarzero://` links.

The project does not publish the app to the App Store. This page shows how to build it and sign it with your own Apple developer account. You then put it on TestFlight for yourself and your team, and point your server's push notifications at it. Everything that names you (bundle ID, team, keys) comes from your environment, so nothing personal goes into the repository.

## What you need

- A Mac with Xcode 26 or later. Xcode 27.1 with the iOS 26.5 simulator is known to work. The scripts use the Xcode that `xcode-select -p` names, or `/Applications/Xcode.app` when that is only the command line tools; set `DEVELOPER_DIR` to use another Xcode.
- [Bun](https://bun.sh) 1.4 (CI uses 1.4.3) and [Rust](https://rustup.rs) 1.100 or later. Add the iOS targets and the LLVM tools once:

    ```sh
    rustup target add aarch64-apple-ios aarch64-apple-ios-sim
    rustup component add llvm-tools
    ```

    The LLVM tools keep the app's Swift plugin linkable with recent Xcode versions.

- About 8 GB of free disk. The simulator build needs about 3 GB (Rust 2 GB, web packages 1 GB). A release archive needs 2 GB more, and a new simulator about 2 GB.

- A running Omegastar Zero server (see [Install](../install.md)).
- For TestFlight: a membership in the [Apple Developer Program](https://developer.apple.com/programs/). An individual membership works.

## 1. Try it in the simulator

The simulator works without an Apple account:

```sh
scripts/ios/sim.sh                      # first available iPhone
scripts/ios/sim.sh --device "iPhone 17 Pro"
OMZ_IOS_SIM_UDID=<udid> scripts/ios/sim.sh
```

The script builds the app, boots the simulator, opens its window (Simulator, or DeviceHub from Xcode 27), installs and starts the app. The first build takes a few minutes, mostly downloads; later ones take under a minute.

On the first screen, tap **Connect to a running server** and enter the server's address and its certificate fingerprint: 64 hex digits, the SHA-256 of the server's certificate. `omzero profile show` prints it on a computer that already connects. With a pairing code from the installer, tap **I have a pairing code** instead. The simulator uses the Mac's network, so a server on the same Mac is `https://127.0.0.1:7443`.

Simulators get real push tokens, and you can deliver a notification to one by hand with a payload in the server's format (see [Payload](#payload)):

```sh
xcrun simctl push booted org.omegastarzero.app payload.json
```

Every script takes `--dry-run` to show what it would run.

## 2. Choose your bundle ID

A bundle ID is a reverse domain name that identifies the app, such as `com.yourname.omegastarzero`. It must be unique across the App Store, so use a domain you own or your name. The default, `org.omegastarzero.app`, is only for simulator builds.

```sh
export OMZ_IOS_BUNDLE_ID=com.yourname.omegastarzero
```

## 3. Register the App ID with Push Notifications

1. Sign in to [developer.apple.com/account](https://developer.apple.com/account) and open **Certificates, IDs & Profiles → Identifiers**.
2. Click **+**, choose **App IDs**, then **App**.
3. Enter a description and your bundle ID (explicit, not wildcard).
4. Under **Capabilities**, tick **Push Notifications**. Face ID needs no capability.
5. Click **Continue**, then **Register**.

Your **Team ID** is on the **Membership details** page; it is ten letters and digits.

```sh
export OMZ_IOS_TEAM_ID=ABCDE12345
```

## 4. Create an APNs key for your server

Your server signs every push with an Apple Push Notification service key. One key works for all your apps and for both the sandbox and production.

1. In **Certificates, IDs & Profiles → Keys**, click **+**.
2. Name it (for example *Omegastar Zero push*), tick **Apple Push Notifications service (APNs)**, click **Configure** and choose **Sandbox & Production**.
3. Click **Continue**, **Register**, then **Download**. You can download the `AuthKey_<KEYID>.p8` file only once, so keep it safe. Note the **Key ID**.

You paste this key into your server in [step 9](#9-turn-on-push-on-your-server).

## 5. Create the app in App Store Connect

TestFlight needs an app record.

1. In [App Store Connect](https://appstoreconnect.apple.com), open **Apps**, click **+**, then **New App**.
2. Choose **iOS**, a name (it must be unique on the App Store; for example *Omegastar Zero (Your team)*), the primary language, your bundle ID and a SKU of your choice.

If you later submit the app for review, start from `app/ios-store/`: the listing text, keywords and privacy answers. Make the 6.9-inch screenshots with `scripts/ios/screenshots.sh` (see [Screenshots](#screenshots)).

## 6. Create an App Store Connect API key

The scripts sign and upload with this key, on your Mac or in CI.

1. In App Store Connect, open **Users and Access → Integrations → App Store Connect API → Team Keys** and click **+**. (Request access first if the page asks.)
2. Name the key and give it the **Admin** role. Admin lets Xcode create the distribution certificate and provisioning profile on its own; **App Manager** is enough if you only upload.
3. Download the `.p8` file (once only) and note the **Key ID** and the **Issuer ID** at the top of the page.

```sh
export ASC_KEY_ID=KEY1234567
export ASC_ISSUER_ID=69a6de7f-0000-0000-0000-000000000000
export ASC_KEY_PATH=$HOME/keys/AuthKey_KEY1234567.p8
```

This is a different key from the APNs key in step 4.

## 7. Archive and export

```sh
scripts/ios/archive.sh --dry-run    # check the settings
scripts/ios/archive.sh
```

The script builds the web app and the Rust library, archives the app with your team and bundle ID, and exports an `.ipa` for App Store Connect with `scripts/ios/ExportOptions.plist`. The build number (`CFBundleVersion`) is the current UTC time as `yyyymmddHHMM`, so every upload is higher than the last; set `OMZ_IOS_BUILD_NUMBER` to choose it. The output lands in `app/src-tauri/gen/apple/build/release/` (set `OMZ_IOS_OUT` to change it).

Without an API key the export uses the Apple accounts signed in to Xcode (**Xcode → Settings → Accounts**).

`scripts/ios/archive.sh --unsigned` archives without signing at all, which needs no Apple account; it is how you check that the project builds.

## 8. Upload to TestFlight

```sh
scripts/ios/upload-testflight.sh
```

It validates the `.ipa`, then uploads it with `xcrun altool`. After Apple processes the build (usually a few minutes), it shows under **TestFlight** in App Store Connect:

1. Answer the export compliance question for the build (see [Encryption and export compliance](#encryption-and-export-compliance)).
2. Add yourself and your team under **Internal Testing**. Internal testers need no review.
3. Install **TestFlight** from the App Store on your iPhone and open the invitation.

## 9. Turn on push on your server

1. Open the app (or the web app) as an admin, then **Settings → Notifications → Apple push setup**.
2. Enter your **Team ID**, the APNs **Key ID** from step 4 and your **bundle ID**.
3. Choose the environment: **Production** for TestFlight and App Store builds; **Sandbox** for builds you run from Xcode on a device, and for simulators.
4. Paste the contents of the APNs `.p8` file, or choose the file, and click **Save**. The server stores the key encrypted and never shows it again.
5. Click **Test**. Each of your registered devices should answer **Sent**.

## 10. Get notifications on your iPhone

1. Sign in on the iPhone.
2. Tap the bell, then **Turn on**, and allow notifications. The app registers the device with your server.
3. In Settings → Notifications, choose what reaches your phone: direct messages, mentions, replies in topics you follow, connection requests, Docs, shared passwords and roles, plus quiet hours. The inbox keeps everything either way.
4. Tap Send a test notification there to check.

From a notification you can reply to a chat message without opening the app, mark it read, or approve and deny a connection request. Tapping it opens the conversation, page or request. The badge shows your unread count. Signing out removes the device from the server.

To unlock Passwords with Face ID:

1. Unlock your vault once with the master password.
2. Tap the shield in the vault toolbar and confirm.

The vault key then lives in the iPhone's keychain and never leaves the device. A new master password turns Face ID unlock off.

## Screenshots

`scripts/ios/screenshots.sh` takes the whole screenshot set in one go against a running server, for an App Store listing or a review. It builds the app and installs it fresh on a simulator. Then it walks through sign-in, People, Chat, Docs, the notification permission, a banner, Settings → Notifications, Passwords with Face ID, the dark theme and the Home Screen badge. It needs [Maestro](https://maestro.dev) besides Xcode, and Maestro needs Java 17 or later: install a JDK (for example Temurin 21) and set `JAVA_HOME` to it.

```sh
export OMZ_SHOT_FINGERPRINT=<the server's certificate fingerprint>
export OMZ_SHOT_EMAIL=you@example.com OMZ_SHOT_PASSWORD=… OMZ_SHOT_VAULT=<Passwords master password>
scripts/ios/screenshots.sh https://your-server:7443 ~/omz-shots
```

The PNGs come out numbered in the order above, at the simulator's full resolution, with the status bar at 9:41. The App Store's 6.9-inch size is 1320 × 2868, which an iPhone 17 Pro Max simulator gives; pick it with `OMZ_IOS_SIM_UDID`. If the screenshots come out black, which some Xcode versions do for a simulator booted over SSH, boot it from the Mac's own session first.

## Build in GitHub Actions

`.github/workflows/ios.yml` builds and exports the app on a macOS runner, and uploads it to TestFlight when you ask. It only runs by hand (**Actions → ios → Run workflow**), and without the secrets below it stops with a notice instead of failing.

| Secret | Value |
|--------|-------|
| `OMZ_IOS_TEAM_ID` | Your Team ID |
| `ASC_KEY_ID` | The App Store Connect API Key ID |
| `ASC_ISSUER_ID` | The Issuer ID |
| `ASC_KEY_P8` | The contents of the API key's `.p8` file |

Set the repository variable `OMZ_IOS_BUNDLE_ID` to your bundle ID. The `.ipa` is attached to the run as an artifact.

## Encryption and export compliance

The app uses encryption beyond what iOS itself provides. It talks to your server over TLS with its own pinned TLS client (rustls). Passwords encrypts your vault on the device with AES-256 and HMAC-SHA256, RSA-OAEP and PBKDF2, through the system's Web Crypto. So `ITSAppUsesNonExemptEncryption` in `Info.plist` is `YES`, and `NO` would be wrong.

All of it uses standard, published algorithms and protects your own data and your connection to your own server. Anyone can get the app. That puts it under the mass-market rules of the US Export Administration Regulations (Category 5, Part 2; License Exception ENC, §740.17(b)(1)), so it needs no export license. What that means for you:

1. In App Store Connect, answer the encryption questions for the app. It uses encryption, and it implements **standard encryption algorithms instead of, or in addition to, the encryption in Apple's operating system**. None of it is proprietary.
2. Submit the yearly self-classification report to the US Bureau of Industry and Security, as §740.17(b)(1) asks of mass-market products. If you distribute in France, Apple asks for the French encryption declaration as well.
3. Once App Store Connect accepts the answers, it gives you an export compliance code. Add it to `Info.plist` as `ITSEncryptionExportComplianceCode` so later uploads skip the question.

This is the usual path for apps with end-to-end encryption; check it against your own situation, since you are the one distributing the app.

## Privacy

- `PrivacyInfo.xcprivacy` declares no tracking and no collected data, and gives the reasons for the system APIs the app's libraries use (user defaults, file timestamps, boot time for timers).
- The app sends data only to the server you connect it to, which you run. For the App Store privacy questions that means **Data Not Collected**: you, the developer, receive nothing. `app/ios-store/app-privacy.md` lists the answers.
- Usage strings: Face ID (unlock Passwords), camera (profile photos and video in meetings), microphone (talking in meetings) and photo library (profile photos and chat pictures).

## Payload

The server sends this payload; the app reads `omz` and the system reads `aps`:

```json
{
  "aps": {
    "alert": {"title": "Mara Okafor", "subtitle": "#product > Q1 roadmap", "body": "Roadmap draft is up in Docs"},
    "sound": "default", "badge": 3, "thread-id": "chat:stream:12:Q1 roadmap",
    "category": "CHAT_MESSAGE", "mutable-content": 1
  },
  "omz": {
    "id": "<inbox id>", "kind": "chat.mention", "url": "/chat/channel/12/topic/Q1%20roadmap",
    "chat": {"type": "stream", "stream_id": 12, "topic": "Q1 roadmap"}
  }
}
```

`category` picks the buttons: `CHAT_MESSAGE` (Reply, Mark as read), `CONNECTION_REQUEST` (Approve, Deny; `omz.data.request_id` names the request) and `GENERIC` (Mark as read). `url` is the app path a tap opens.

## Troubleshooting

| What you see | What to do |
|--------------|------------|
| *no valid "aps-environment" entitlement* when turning on notifications | The App ID lacks Push Notifications, or the profile predates it. Tick the capability (step 3) and archive again. |
| Test says *Apple answered 400: BadDeviceToken* | The environment does not match the build: TestFlight builds need **Production**, Xcode and simulator builds **Sandbox**. |
| *403: InvalidProviderToken* | The Team ID or Key ID does not belong to the `.p8` key. |
| *400: DeviceTokenNotForTopic* or *TopicDisallowed* | The bundle ID in Apple push setup is not the one the app was built with. |
| Linking fails with *Undefined symbols: _init_plugin_native* | Run `rustup component add llvm-tools` and build again. |
| *tool 'xcodebuild' requires Xcode, but active developer directory '/Library/Developer/CommandLineTools'* | You ran the Tauri CLI yourself while the command line tools are selected. Use the scripts, which find Xcode, or run `sudo xcode-select -s /Applications/Xcode.app` once. |
| *Unable to find application named 'Simulator'* | Xcode 27 shows simulators in DeviceHub: `open -a /Applications/Xcode.app/Contents/Applications/DeviceHub.app`. |
| Screenshots or Maestro steps hit *Speed up your typing* | A new simulator explains swipe typing the first time the keyboard opens. Tap Continue once; `screenshots.sh` turns it off for you. |
| No banner while the app is open | Check **Settings → Notifications** on the iPhone, and that the kind is switched on in the app's Settings → Notifications. |
