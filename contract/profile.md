# Profile file

The CLI and the desktop app share one file that remembers the servers you use.

## Location

`$XDG_CONFIG_HOME/omegastar-zero/profiles.toml`, falling back to `~/.config/omegastar-zero/profiles.toml` when `XDG_CONFIG_HOME` is unset. The same path is used on macOS. The file is created with mode `0600`.

## Shape

```toml
current = "default"

[profiles.default]
url = "https://203.0.113.7:7443"
fingerprint = "ab12…"
api_key = "omz_live_…"
setup_token = "…"
session = "…"
```

| Key | Meaning |
|-----|---------|
| `current` | Name of the profile commands use when none is given. |
| `profiles.<name>.url` | Base URL of the server: an address with port, or a domain such as `https://work.example.com`. |
| `profiles.<name>.fingerprint` | Pinned SHA-256 of the server's leaf certificate, lowercase hex. Empty when the server has a certificate from a public CA. |
| `profiles.<name>.api_key` | Personal API key used by the CLI and by agents. The app signs in with a session cookie instead. |
| `profiles.<name>.setup_token` | Present only while the server's setup is incomplete. |
| `profiles.<name>.session` | Session token of the app's sign-in, sent as `Authorization: Bearer`. |

An empty string counts as an absent key.

## Environment overrides

`omzero` reads these variables before the file, so scripts and agents can run without a profile:

- `OMZ_URL` sets the server URL.
- `OMZ_API_KEY` sets the API key.
- `OMZ_FINGERPRINT` sets the pinned certificate fingerprint.
- `OMZ_PROFILE` picks a profile by name instead of `current`.
