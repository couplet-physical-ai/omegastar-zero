# Passwords

Passwords is a team password vault, backed by the bundled Vaultwarden server. Items are encrypted and decrypted in the app with each person's master password; the server never sees a secret or a master password.

![The vault](../assets/screens/passwords.png)

## What it does

- **Your vault.** Logins, notes and other items, with search and a password generator.
- **Shared vault.** One organization, *Shared*, for items the whole team uses. The first admin to unlock their vault creates it, and admins admit each new member once that person has set up their vault.
- **Enrolling.** Everyone added in [People](people.md) gets a vault invite. On first use, the app creates the account and asks for a master password, which cannot be recovered if it is lost.
- **Locking.** The lock button in the vault toolbar forgets the keys until you unlock again.

The daemon proxies Vaultwarden at `/vault/*`, including its notification websocket, so official Bitwarden-compatible clients can also point at `https://<your-server>/vault`.

## Permissions

| Permission | Allows |
|------------|--------|
| `passwords:read` | See your vault account state and the Shared vault. |
| `passwords:write` | Create your vault account invite. |
| `passwords:admin` | List every vault account and whether it is in the Shared vault. |

Members get read and write.
