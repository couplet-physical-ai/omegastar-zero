# App Privacy answers

**Data collection: No, we do not collect data from this app.**

Apple counts data as collected when it leaves the device and the developer, or a partner, can reach it. The app sends data only to the Omegastar Zero server the person connects it to. Their own team runs that server, and the developer of the app receives nothing:

- No analytics, crash reporting, advertising or tracking SDKs.
- No requests to any host but the connected server, apart from Apple's push service delivering the notifications the team's own server sends.
- Push tokens go to the team's server only, to send that person notifications.
- Passwords items are encrypted on the device before they reach the server.

The privacy manifest is `app/src-tauri/gen/apple/omz-app_iOS/PrivacyInfo.xcprivacy`. It declares no tracking, no tracking domains and no collected data types. It gives the reasons for the system APIs the app's libraries call: user defaults (CA92.1), file timestamps (C617.1) and system boot time (35F9.1).

If you publish the app and also run the server for other organizations, you do receive their data; answer the questions for that service instead.
