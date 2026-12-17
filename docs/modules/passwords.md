# Passwords

Passwords is a team password vault, backed by the bundled Vaultwarden server. Items are encrypted and decrypted in the app with each person's master password; the server never sees a secret or a master password.

![The vault](../assets/screens/passwords.png)

## What it does

- Your vault: logins, notes and other items, with search and a password generator.
- Shared vault: one organization, *Shared*, for items the whole team uses. The first admin to unlock their vault creates it, and admins admit each new member once that person has set up their vault. Admitting someone wraps the Shared key for them. A person with `passwords:admin` who is already in Shared becomes an admin of it the next time they open Passwords, so they can admit people too. Moving an item into Shared seals it, and the keys of its attached files, with the Shared key, so members can open the files as well.
- Enrolling: everyone added in [People](people.md) gets a vault invite. On first use, the app creates the account and asks for a master password, which cannot be recovered if it is lost.
- Locking: the lock button in the vault toolbar forgets the keys until you unlock again.
- Managing access: admins open **Access** in the vault header to see every vault account and change what each one has. See [Managing access](#managing-access).

In the [iPhone app](../mobile/ios.md), Face ID can open the vault. Tap the shield in the vault toolbar and confirm your master password to turn it on. From then on the vault key stays in the iPhone's keychain, where only Face ID or the passcode can read it. It starts off, and a new master password turns it off again.

The daemon proxies Vaultwarden at `/vault/*`, including its notification websocket, so official Bitwarden-compatible clients can also point at `https://<your-server>/vault`.

## Managing access

**Access** lists every vault account. For each one an admin can:

- take them out of Shared (`passwords.shared_remove`). Their own vault stays.
- make an admin of Shared a plain member again (`passwords.shared_admin_remove`).
- unenroll them (`passwords.unenroll`). This deletes their vault account and every item in their own vault, which cannot be brought back. They can enroll again later.

Shared always keeps an admin, so the last one cannot be removed. When its only owner steps down or leaves, another admin of Shared becomes its owner.

Someone who still holds `passwords:admin` becomes an admin of Shared again the next time they open Passwords. Take that permission away in [Access](access.md) first.

## Permissions

| Permission | Allows |
|------------|--------|
| `passwords:read` | See your vault account state and the Shared vault. |
| `passwords:write` | Create your vault account invite. |
| `passwords:admin` | List every vault account and whether it is in the Shared vault, become an admin of Shared to admit members, take people out of Shared or its admins, and unenroll vault accounts. |

Members get read and write.
